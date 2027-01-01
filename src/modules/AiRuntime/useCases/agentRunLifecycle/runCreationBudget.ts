import { AGENT_RUN_ACTIVE_PHASES, AGENT_RUN_SCHEMA_VERSION } from '../../models/AgentRun';
import { readAgentResourceLimits } from '../../stores/agentResourceLimitsStore';
import { persistAgentRunState, readAgentRunState } from '../../stores/agentRunStore';
import { readBudgetReservationRefusal } from '../readBudgetReservationRefusal';
import { requireAdmittedAgentRun } from '../requireAdmittedAgentRun';

import { DEFAULT_GRANTS, DEFAULT_SCOPE, runFoundationFunctions } from './runFoundation';

import type { AgentExecutionMode } from '../../models/AgentExecutionMode';
import type { AgentRunCreationRefusalReason } from '../../models/AgentResourceLimits';
import type {
    AgentRun,
    AgentRunBudgetAttempt,
    AgentRunBudgets,
    AgentRunDecisionResume,
    AgentRunGrants,
    AgentRunPhase,
    AgentRunScope,
} from '../../models/AgentRun';
import type { AiBackendPreference } from '../../models/LlmOrchestrationTypes';

const {
    armConfiguredAgentRunBudgets,
    assertNonEmpty,
    getAgentRun,
    isRunHoldingCapacity,
    refuseDeferredMediaGrants,
    updateAgentRun,
} = runFoundationFunctions;

export type CreateAgentRunInput = {
    runId: string;
    request: string;
    mode: AgentExecutionMode;
    createdRevision: string | null;
    requestedRoute?: AiBackendPreference;
    selectedRouteId?: string;
    createdAt?: number;
    scope?: AgentRunScope;
    grants?: AgentRunGrants;
    budgets?: AgentRunBudgets;
    resume?: AgentRunDecisionResume;
};

export type CreateAgentRunResult =
    { status: 'created' } | { status: 'hard-limit-reached'; reason: AgentRunCreationRefusalReason };

function createAgentRun(input: CreateAgentRunInput): CreateAgentRunResult {
    assertNonEmpty(input.runId, 'runId');
    assertNonEmpty(input.request, 'request');
    const state = readAgentRunState();
    if (state.runs.some((run) => run.runId === input.runId)) {
        throw new Error(`Agent run already exists: ${input.runId}`);
    }
    const configuredLimits = readAgentResourceLimits();
    const createdAt = input.createdAt ?? Date.now();
    if (input.request.length > configuredLimits.requestChars) {
        return { status: 'hard-limit-reached', reason: 'requestChars' };
    }
    if (
        state.runs.filter((run) => isRunHoldingCapacity(run, createdAt, configuredLimits)).length >=
        configuredLimits.concurrentRuns
    ) {
        return { status: 'hard-limit-reached', reason: 'concurrentRuns' };
    }
    const phase: AgentRunPhase = 'created';
    const run: AgentRun = {
        schemaVersion: AGENT_RUN_SCHEMA_VERSION,
        runId: input.runId,
        request: input.request,
        mode: input.mode,
        phase,
        revisions: {
            created: input.createdRevision,
            planned: null,
            approved: null,
            committed: null,
        },
        scope: structuredClone(input.scope ?? DEFAULT_SCOPE),
        grants: structuredClone(refuseDeferredMediaGrants(input.grants ?? DEFAULT_GRANTS)),
        budgets: structuredClone(input.budgets ?? armConfiguredAgentRunBudgets(configuredLimits)),
        budgetAttempts: [],
        plan: null,
        decision: null,
        resume: input.resume ? structuredClone(input.resume) : null,
        batches: [],
        receipts: [],
        renders: [],
        analyses: [],
        modelRoute: {
            requestedRoute: input.requestedRoute ?? 'legacy-unknown',
            selectedRouteId: input.selectedRouteId ?? null,
        },
        providerUsage: [],
        errors: [],
        saga: { schemaVersion: 1, steps: [] },
        cancellation: {
            generation: 0,
            requestedAt: null,
            reason: null,
            consumerAcknowledgedAt: null,
            transportAcknowledgedAt: null,
            backendAcknowledgedAt: null,
        },
        committedWork: [],
        retriableWork: [],
        temporaryAssets: [],
        pendingEffectContinuations: [],
        preparedStemImports: [],
        manualResume: { required: false, reason: null, workIds: [], requiredAt: null },
        workLeases: [],
        contextEvidence: null,
        createdAt,
        activeSince: AGENT_RUN_ACTIVE_PHASES.has(phase) ? createdAt : null,
        updatedAt: createdAt,
    };
    persistAgentRunState({ ...state, runs: [...state.runs, requireAdmittedAgentRun(run)] }, createdAt);
    return { status: 'created' };
}

export type AgentRunBudgetReservation = {
    attemptId: string;
    category: string;
    estimate: number;
    provenance: AgentRunBudgetAttempt['provenance'];
    estimateMethod?: AgentRunBudgetAttempt['estimateMethod'];
};

export type AgentRunBudgetReservationInput = AgentRunBudgetReservation & {
    runId: string;
};

export type AgentRunBudgetReservationResult = { status: 'reserved' | 'hard-limit-reached'; reason?: string };

function isRunActiveDurationExceeded(run: AgentRun, reservedAt: number): boolean {
    if (run.activeSince === null) {
        return false;
    }
    return reservedAt - run.activeSince > readAgentResourceLimits().runDurationMs;
}

function reserveAgentRunBudgetBatch(input: {
    runId: string;
    attempts: readonly AgentRunBudgetReservation[];
    reservedAt?: number;
}): AgentRunBudgetReservationResult {
    const run = getAgentRun(input.runId);
    if (run === null) {
        throw new Error(`Unknown agent run: ${input.runId}`);
    }
    const reservedAt = input.reservedAt ?? Date.now();
    // The wall-clock limit bounds the stretch a run is actually working, not the wall time since it
    // was created: a run parked for approval spends no machine resources, and its approval must still
    // be able to reserve the work it was parked for.
    if (isRunActiveDurationExceeded(run, reservedAt)) {
        return { status: 'hard-limit-reached', reason: 'runDurationMs' };
    }
    const attemptIds = new Set<string>();
    const newAttempts: AgentRunBudgetReservation[] = [];
    const additionalByCategory = new Map<string, number>();
    for (const attempt of input.attempts) {
        if (!Number.isFinite(attempt.estimate) || attempt.estimate < 0) {
            throw new Error('Budget estimate must be a non-negative finite number');
        }
        if (attemptIds.has(attempt.attemptId)) {
            throw new Error(`Duplicate budget attempt: ${attempt.attemptId}`);
        }
        attemptIds.add(attempt.attemptId);
        if (run.budgetAttempts.some((existing) => existing.attemptId === attempt.attemptId)) {
            continue;
        }
        newAttempts.push(attempt);
        additionalByCategory.set(
            attempt.category,
            (additionalByCategory.get(attempt.category) ?? 0) + attempt.estimate
        );
    }
    const refusedReason = readBudgetReservationRefusal(run, newAttempts.length, additionalByCategory);
    if (refusedReason !== null) {
        return { status: 'hard-limit-reached', reason: refusedReason };
    }
    if (newAttempts.length === 0) {
        return { status: 'reserved' };
    }
    updateAgentRun(input.runId, reservedAt, (current) => {
        const consumed = structuredClone(current.budgets.consumed);
        for (const [category, additional] of additionalByCategory) {
            consumed[category] = (consumed[category] ?? 0) + additional;
        }
        return {
            ...current,
            budgets: { ...current.budgets, consumed },
            budgetAttempts: [
                ...current.budgetAttempts,
                ...newAttempts.map((attempt) => {
                    const nextAttempt: AgentRunBudgetAttempt = {
                        attemptId: attempt.attemptId,
                        category: attempt.category,
                        reserved: attempt.estimate,
                        actual: 0,
                        provenance: attempt.provenance,
                        final: false,
                    };
                    if (attempt.estimateMethod !== undefined) {
                        nextAttempt.estimateMethod = attempt.estimateMethod;
                    }
                    return nextAttempt;
                }),
            ],
        };
    });
    return { status: 'reserved' };
}

function reserveAgentRunBudget(
    input: AgentRunBudgetReservationInput & { reservedAt?: number }
): AgentRunBudgetReservationResult {
    return reserveAgentRunBudgetBatch({ ...input, attempts: [input] });
}

function reconcileAgentRunBudgetAttempt(input: {
    runId: string;
    attemptId: string;
    consumed: number;
    mode: 'delta' | 'cumulative' | 'final';
    provenance: AgentRunBudgetAttempt['provenance'];
    reconciledAt?: number;
}): AgentRun {
    if (!Number.isFinite(input.consumed) || input.consumed < 0) {
        throw new Error('Budget usage must be a non-negative finite number');
    }
    return updateAgentRun(input.runId, input.reconciledAt ?? Date.now(), (run) => {
        const index = run.budgetAttempts.findIndex((attempt) => attempt.attemptId === input.attemptId);
        const previous = run.budgetAttempts[index];
        if (previous === undefined) {
            throw new Error(`Unknown budget attempt: ${input.attemptId}`);
        }
        // A final settle refunds the reservation's unused remainder exactly once; a second one would
        // refund it again and erase another attempt's live reservation on the same run.
        if (input.mode === 'final' && previous.final) {
            throw new Error(`Budget attempt already final: ${input.attemptId}`);
        }
        const actual =
            input.mode === 'delta' ? previous.actual + input.consumed : Math.max(previous.actual, input.consumed);
        const additionalCeiling = Math.max(0, actual - previous.reserved);
        const attempts = [...run.budgetAttempts];
        attempts[index] = {
            ...previous,
            reserved: Math.max(previous.reserved, actual),
            actual,
            provenance: input.provenance,
            final: previous.final || input.mode === 'final',
        };
        const consumedDelta = input.mode === 'final' ? actual - previous.reserved : additionalCeiling;
        let budgets = run.budgets;
        if (consumedDelta !== 0) {
            budgets = {
                ...run.budgets,
                consumed: {
                    ...run.budgets.consumed,
                    [previous.category]: Math.max(0, (run.budgets.consumed[previous.category] ?? 0) + consumedDelta),
                },
            };
        }
        return {
            ...run,
            budgetAttempts: attempts,
            budgets,
        };
    });
}

export const runCreationBudgetFunctions = {
    createAgentRun,
    reserveAgentRunBudgetBatch,
    reserveAgentRunBudget,
    reconcileAgentRunBudgetAttempt,
} as const;
