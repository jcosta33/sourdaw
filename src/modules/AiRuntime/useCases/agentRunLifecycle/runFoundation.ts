import {
    AGENT_RUN_ACTIVE_PHASES,
    AGENT_RUN_TERMINAL_PHASES,
    hasRemainingScheduledBatches,
    trackActiveSince,
} from '../../models/AgentRun';
import {
    persistAgentRunState,
    persistAgentRunStateAtomically,
    readAgentRunState,
    resetAgentRunState,
} from '../../stores/agentRunStore';
import { reduceAgentRunTransition } from '../agentRequestOrchestration/reduceAgentRunTransition';
import { retainedRenderReceipts } from '../agentRequestOrchestration/retainedRenderReceipts';
import { requireAdmittedAgentRun } from '../requireAdmittedAgentRun';

import type { AgentContextEvidence } from '../../models/AgentContext';
import type { AgentResourceLimitCategory, AgentResourceLimits } from '../../models/AgentResourceLimits';
import type {
    AgentRun,
    AgentRunBatch,
    AgentRunBudgets,
    AgentRunGrants,
    AgentRunPendingEffectContinuation,
    AgentRunPendingEffectRecovery,
    AgentRunPhase,
    AgentRunPreparedStemImportRecoveryCapsule,
    AgentRunScope,
    AgentRunState,
} from '../../models/AgentRun';

/** Batches a cancellation leaves as they settled: what committed, changed nothing, or was skipped stays so. */
export const SETTLED_BATCH_STATUSES: ReadonlySet<AgentRunBatch['status']> = new Set<AgentRunBatch['status']>([
    'committed',
    'no-op',
    'skipped',
]);

export const DEFAULT_SCOPE: AgentRunScope = {
    targetIds: [],
    targetRanges: [],
    protectedTargetIds: [],
    protectedRanges: [],
};

export const DEFAULT_GRANTS: AgentRunGrants = {
    allowedOperationPrefixes: [],
    create: false,
    delete: false,
    routing: false,
    tempo: false,
    master: false,
    file: false,
    audioUpload: false,
    remoteGeneration: false,
    autoCommit: false,
};

/** Limits the lifecycle enforces itself; they are ceilings on the run, never spendable budgets. */
export const LIFECYCLE_ENFORCED_LIMIT_CATEGORIES: ReadonlySet<string> = new Set<AgentResourceLimitCategory>([
    'requestChars',
    'concurrentRuns',
    'runDurationMs',
]);

/** Limits the provider boundary reads on every request; a run's budgets never carry them either. */
export const PROVIDER_BOUNDARY_LIMIT_CATEGORIES: ReadonlySet<string> = new Set<AgentResourceLimitCategory>([
    'maxProviderToolCalls',
    'maxModelOutputTokens',
]);

/** Limits a planner measurement reads each time it runs; a run's budgets never carry them either. */
export const MEASUREMENT_BOUND_LIMIT_CATEGORIES: ReadonlySet<string> = new Set<AgentResourceLimitCategory>([
    'measurementMeasuredSeconds',
    'measurementRenderedSeconds',
    'measurementWallClockMs',
]);

/**
 * A run counts toward `concurrentRuns` only while it can still reserve work. Once its current active
 * stretch exceeds `runDurationMs`, `reserveAgentRunBudgetBatch` refuses every further reservation for
 * it, so it holds no live capacity and must not go on blocking new runs forever — an active-phase run
 * abandoned by an interrupted session or a thrown caller ages out instead of counting indefinitely.
 */
function isRunHoldingCapacity(run: AgentRun, now: number, limits: AgentResourceLimits): boolean {
    return (
        AGENT_RUN_ACTIVE_PHASES.has(run.phase) &&
        run.activeSince !== null &&
        now - run.activeSince <= limits.runDurationMs
    );
}

function armConfiguredAgentRunBudgets(limits: AgentResourceLimits): AgentRunBudgets {
    const armed: Record<string, number> = {};
    for (const [category, limit] of Object.entries(limits)) {
        const armsRun =
            !LIFECYCLE_ENFORCED_LIMIT_CATEGORIES.has(category) &&
            !PROVIDER_BOUNDARY_LIMIT_CATEGORIES.has(category) &&
            !MEASUREMENT_BOUND_LIMIT_CATEGORIES.has(category);
        if (armsRun) {
            armed[category] = limit;
        }
    }
    return { limits: armed, consumed: {} };
}

/**
 * Agent media listening and generated media are deferred capabilities (AC-047), so no run records
 * either grant as held whatever the caller proposed. Every grant a run stores passes through here.
 */
function refuseDeferredMediaGrants(grants: AgentRunGrants): AgentRunGrants {
    return { ...grants, audioUpload: false, remoteGeneration: false };
}

function mergeAgentRunBudgets(current: AgentRunBudgets, next: AgentRunBudgets): AgentRunBudgets {
    const limits = structuredClone(current.limits);
    for (const [category, limit] of Object.entries(next.limits)) {
        limits[category] = limits[category] === undefined ? limit : Math.min(limits[category], limit);
    }
    const consumed = structuredClone(current.consumed);
    for (const [category, amount] of Object.entries(next.consumed)) {
        consumed[category] = Math.max(consumed[category] ?? 0, amount);
    }
    return { limits, consumed };
}

function assertNonEmpty(value: string, field: string): void {
    if (value.trim().length === 0) {
        throw new Error(`${field} must not be empty`);
    }
}

// A run that has reached a terminal phase proposes no further mutation, so the rendered receipts its
// flights retained describe audio nothing can consume; the run's retention map goes with it.
function releaseRetainedRenderReceiptsOnTerminalPhase(current: AgentRun, next: AgentRun): void {
    if (!AGENT_RUN_TERMINAL_PHASES.has(current.phase) && AGENT_RUN_TERMINAL_PHASES.has(next.phase)) {
        retainedRenderReceipts.releaseRun(next.runId);
    }
}

function updateAgentRun(
    runId: string,
    updatedAt: number,
    update: (run: AgentRun) => AgentRun,
    atomic = false
): AgentRun {
    const state = readAgentRunState();
    const index = state.runs.findIndex((run) => run.runId === runId);
    const current = state.runs[index];
    if (current === undefined) {
        throw new Error(`Unknown agent run: ${runId}`);
    }
    const next = requireAdmittedAgentRun(
        trackActiveSince(current, { ...update(structuredClone(current)), updatedAt }, updatedAt)
    );
    const runs = [...state.runs];
    runs[index] = next;
    if (atomic) {
        persistAgentRunStateAtomically({ ...state, runs }, updatedAt);
    } else {
        persistAgentRunState({ ...state, runs }, updatedAt);
    }
    releaseRetainedRenderReceiptsOnTerminalPhase(current, next);
    return structuredClone(next);
}

function updateAgentRunIfPresent(
    runId: string,
    updatedAt: number,
    update: (run: AgentRun) => AgentRun
): AgentRun | null {
    const state = readAgentRunState();
    const index = state.runs.findIndex((run) => run.runId === runId);
    const current = state.runs[index];
    if (current === undefined) {
        return null;
    }
    const next = requireAdmittedAgentRun(
        trackActiveSince(current, { ...update(structuredClone(current)), updatedAt }, updatedAt)
    );
    const runs = [...state.runs];
    runs[index] = next;
    persistAgentRunState({ ...state, runs }, updatedAt);
    releaseRetainedRenderReceiptsOnTerminalPhase(current, next);
    return structuredClone(next);
}

function getPendingEffectRecoveryLedger(state: AgentRunState): AgentRunPendingEffectRecovery[] {
    return state.pendingEffectRecoveryLedger ?? [];
}

function withPendingEffectRecoveryLedger(
    state: AgentRunState,
    pendingEffectRecoveryLedger: AgentRunPendingEffectRecovery[]
): AgentRunState {
    if (pendingEffectRecoveryLedger.length === 0) {
        const { pendingEffectRecoveryLedger: _removed, ...withoutLedger } = state;
        return withoutLedger;
    }
    return { ...state, pendingEffectRecoveryLedger };
}

function getPreparedStemImportRecoveryLedger(state: AgentRunState): AgentRunPreparedStemImportRecoveryCapsule[] {
    return state.preparedStemImportRecoveryLedger ?? [];
}

function withPreparedStemImportRecoveryLedger(
    state: AgentRunState,
    preparedStemImportRecoveryLedger: AgentRunPreparedStemImportRecoveryCapsule[]
): AgentRunState {
    if (preparedStemImportRecoveryLedger.length === 0) {
        const { preparedStemImportRecoveryLedger: _removed, ...withoutLedger } = state;
        return withoutLedger;
    }
    return { ...state, preparedStemImportRecoveryLedger };
}

function isPreparedStemImportRecovery(
    recovery: Pick<AgentRunPreparedStemImportRecoveryCapsule, 'runId' | 'batchId'>,
    input: { runId: string; batchId: string }
): boolean {
    return recovery.runId === input.runId && recovery.batchId === input.batchId;
}

function isPendingEffectRecovery(
    recovery: AgentRunPendingEffectRecovery,
    input: { runId: string; batchId: string }
): boolean {
    return recovery.runId === input.runId && recovery.batchId === input.batchId;
}

function hasSamePendingEffectManualReviewBinding(
    continuation: AgentRunPendingEffectContinuation,
    recovery: AgentRunPendingEffectRecovery
): boolean {
    return (
        recovery.checkpoint === 'durable' &&
        recovery.batchId === continuation.batchId &&
        recovery.receiptIdentity === continuation.receiptIdentity &&
        recovery.serializedBatch === continuation.serializedBatch &&
        recovery.recovery === continuation.recovery &&
        recovery.lastError === continuation.lastError &&
        recovery.sourceRevision === continuation.sourceRevision &&
        JSON.stringify(recovery.authority) === JSON.stringify(continuation.authority) &&
        JSON.stringify(recovery.effects) === JSON.stringify(continuation.effects)
    );
}

function getExactPendingEffectManualReviewSagaStepIds(
    run: AgentRun,
    continuation: AgentRunPendingEffectContinuation
): Set<string> | null {
    const expectedStepIds = new Set(
        continuation.effects.map(({ commandId }) => `effect:${continuation.batchId}:${commandId}`)
    );
    if (continuation.effects.length === 0 || expectedStepIds.size !== continuation.effects.length) {
        return null;
    }
    const targetedSteps = run.saga.steps.filter(({ stepId }) => stepId.startsWith(`effect:${continuation.batchId}:`));
    if (targetedSteps.length !== expectedStepIds.size) {
        return null;
    }
    for (const stepId of expectedStepIds) {
        const matchingSteps = targetedSteps.filter((step) => step.stepId === stepId);
        if (
            matchingSteps.length !== 1 ||
            matchingSteps[0]?.owner !== 'external-effect' ||
            matchingSteps[0].workId !== continuation.batchId ||
            matchingSteps[0].receiptIdentity !== continuation.receiptIdentity ||
            matchingSteps[0].state !== 'manual-repair' ||
            matchingSteps[0].manualReviewDisposition !== undefined
        ) {
            return null;
        }
    }
    return expectedStepIds;
}

function clearAgentRuns(): void {
    resetAgentRunState();
}

function getAgentRun(runId: string): AgentRun | null {
    const run = readAgentRunState().runs.find((candidate) => candidate.runId === runId);
    return run ? structuredClone(run) : null;
}

function retryAgentRunPersistence(runId: string): AgentRun | null {
    const state = readAgentRunState();
    const run = state.runs.find((candidate) => candidate.runId === runId);
    if (!run) {
        return null;
    }
    persistAgentRunState(state);
    return structuredClone(run);
}

function recordAgentRunContextEvidence(input: {
    runId: string;
    evidence: AgentContextEvidence;
    recordedAt?: number;
}): AgentRun {
    return updateAgentRun(input.runId, input.recordedAt ?? Date.now(), (run) => ({
        ...run,
        contextEvidence: structuredClone(input.evidence),
    }));
}

function transitionAgentRunPhase(input: {
    runId: string;
    phase: AgentRunPhase;
    revision?: string;
    transitionedAt?: number;
}): AgentRun {
    return updateAgentRun(input.runId, input.transitionedAt ?? Date.now(), (run) => {
        // A batch that settles as a no-op still leaves the later batches of its schedule owed, so it
        // cannot complete the run they belong to.
        if (input.phase === 'completed' && hasRemainingScheduledBatches(run)) {
            return run;
        }
        const phase = reduceAgentRunTransition(run.phase, { type: 'phase-requested', phase: input.phase });
        const revisions = structuredClone(run.revisions);
        if (input.revision !== undefined) {
            if (input.phase === 'planning') {
                revisions.planned = input.revision;
            } else if (input.phase === 'executing') {
                revisions.approved = input.revision;
            } else if (input.phase === 'completed' || input.phase === 'partially-completed') {
                revisions.committed = input.revision;
            }
        }
        return { ...run, phase, revisions };
    });
}

export const runFoundationFunctions = {
    isRunHoldingCapacity,
    armConfiguredAgentRunBudgets,
    refuseDeferredMediaGrants,
    mergeAgentRunBudgets,
    assertNonEmpty,
    releaseRetainedRenderReceiptsOnTerminalPhase,
    updateAgentRun,
    updateAgentRunIfPresent,
    getPendingEffectRecoveryLedger,
    withPendingEffectRecoveryLedger,
    getPreparedStemImportRecoveryLedger,
    withPreparedStemImportRecoveryLedger,
    isPreparedStemImportRecovery,
    isPendingEffectRecovery,
    hasSamePendingEffectManualReviewBinding,
    getExactPendingEffectManualReviewSagaStepIds,
    clearAgentRuns,
    getAgentRun,
    retryAgentRunPersistence,
    recordAgentRunContextEvidence,
    transitionAgentRunPhase,
} as const;
