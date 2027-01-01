import { trackActiveSince } from '../../models/AgentRun';
import { persistAgentRunState, readAgentRunState } from '../../stores/agentRunStore';
import { reduceAgentRunTransition } from '../agentRequestOrchestration/reduceAgentRunTransition';
import { readManualRepairBase } from '../readManualRepairBase';
import { requireAdmittedAgentRun } from '../requireAdmittedAgentRun';

import { pendingEffectReviewCompletionFunctions } from './pendingEffectReviewCompletion';
import { runFoundationFunctions } from './runFoundation';

import type {
    AgentRun,
    AgentRunPendingEffect,
    AgentRunPendingEffectRecovery,
    AgentRunState,
} from '../../models/AgentRun';

const {
    getExactPendingEffectManualReviewSagaStepIds,
    getPendingEffectRecoveryLedger,
    hasSamePendingEffectManualReviewBinding,
    isPendingEffectRecovery,
    withPendingEffectRecoveryLedger,
} = runFoundationFunctions;

const { hasExactlySettledPendingEffectContinuation, recordAgentRunSagaCompensation, recordAgentRunCommittedWork } =
    pendingEffectReviewCompletionFunctions;

function requireManualRepairEffects(
    effects: AgentRunPendingEffect[],
    preserveEffects: boolean | undefined
): AgentRunPendingEffect[] {
    if (preserveEffects) {
        return effects;
    }
    return effects.map((effect) =>
        effect.kind === 'external-effect' ? { ...effect, remediation: 'manual-repair' } : effect
    );
}

function requireAgentRunPendingEffectManualRepair(input: {
    runId: string;
    batchId: string;
    reason: string;
    requiredAt?: number;
    preserveEffects?: boolean;
}): AgentRun {
    const requiredAt = input.requiredAt ?? Date.now();
    const state = readAgentRunState();
    const runIndex = state.runs.findIndex((run) => run.runId === input.runId);
    const run = state.runs[runIndex];
    if (run === undefined) {
        throw new Error(`Unknown agent run: ${input.runId}`);
    }
    const continuation = run.pendingEffectContinuations.find((candidate) => candidate.batchId === input.batchId);
    const recovery = getPendingEffectRecoveryLedger(state).find((candidate) =>
        isPendingEffectRecovery(candidate, input)
    );
    if (!continuation && !recovery) {
        const settledSteps = run.saga.steps.filter(
            (step) => step.owner === 'external-effect' && step.workId === input.batchId
        );
        if (
            settledSteps.length > 0 &&
            settledSteps.every((step) => step.state === 'reviewed' && step.manualReviewDisposition !== undefined)
        ) {
            return structuredClone(run);
        }
    }
    if (!continuation || !recovery || recovery.checkpoint !== 'durable') {
        throw new Error(`Unknown durable pending effect continuation: ${input.batchId}`);
    }
    const next = {
        ...run,
        updatedAt: requiredAt,
        saga: {
            ...run.saga,
            steps: run.saga.steps.map((step) => {
                if (step.owner !== 'external-effect' || step.workId !== input.batchId) {
                    return step;
                }
                return { ...step, state: 'manual-repair', updatedAt: requiredAt };
            }),
        },
        pendingEffectContinuations: run.pendingEffectContinuations.map((candidate) => {
            if (candidate.batchId !== input.batchId) {
                return candidate;
            }
            return {
                ...readManualRepairBase(candidate, input.preserveEffects),
                effects: requireManualRepairEffects(candidate.effects, input.preserveEffects),
                recovery: 'manual-repair',
                lastError: input.reason,
            };
        }),
    } satisfies AgentRun;
    const runs = [...state.runs];
    runs[runIndex] = requireAdmittedAgentRun(next);
    const pendingEffectRecoveryLedger = getPendingEffectRecoveryLedger(state).map(
        (candidate): AgentRunPendingEffectRecovery => {
            if (!isPendingEffectRecovery(candidate, input)) {
                return candidate;
            }
            return {
                ...readManualRepairBase(candidate, input.preserveEffects),
                effects: requireManualRepairEffects(candidate.effects, input.preserveEffects),
                recovery: 'manual-repair',
                lastError: input.reason,
            };
        }
    );
    persistAgentRunState(withPendingEffectRecoveryLedger({ ...state, runs }, pendingEffectRecoveryLedger), requiredAt);
    return structuredClone(next);
}

function completedPendingEffectSteps(
    run: AgentRun,
    input: { batchId: string; receiptIdentity: string },
    completedAt: number
): AgentRun['saga']['steps'] {
    return run.saga.steps.map((step) => {
        if (step.owner !== 'external-effect' || step.workId !== input.batchId) {
            return step;
        }
        return {
            ...step,
            receiptIdentity: input.receiptIdentity,
            state: 'committed',
            updatedAt: completedAt,
        };
    });
}

function hasUnsettledPendingEffectSagaStep(steps: AgentRun['saga']['steps']): boolean {
    return steps.some(
        (step) =>
            step.state === 'pending' ||
            step.state === 'external-pending' ||
            step.state === 'uncompensated' ||
            step.state === 'manual-repair'
    );
}

function hasPendingEffectRecoveryObligation(
    run: AgentRun,
    pendingEffectContinuations: AgentRun['pendingEffectContinuations'],
    steps: AgentRun['saga']['steps'],
    batchId: string
): boolean {
    if (hasUnsettledPendingEffectSagaStep(steps)) {
        return true;
    }
    if (pendingEffectContinuations.length > 0) {
        return true;
    }
    if (run.workLeases.some((lease) => lease.terminalState === null)) {
        return true;
    }
    if (run.temporaryAssets.some((asset) => asset.status !== 'released')) {
        return true;
    }
    return run.manualResume.required && run.manualResume.workIds.some((workId) => workId !== batchId);
}

function manualResumeForPendingEffect(run: AgentRun, hasRecoveryObligation: boolean): AgentRun['manualResume'] {
    if (hasRecoveryObligation) {
        return run.manualResume;
    }
    return { required: false, reason: null, workIds: [], requiredAt: null };
}

function completedPendingEffectBatches(
    run: AgentRun,
    input: { batchId: string; receiptIdentity: string },
    completedContinuation: AgentRun['pendingEffectContinuations'][number]
): AgentRun['batches'] {
    if (!run.batches.some((batch) => batch.batchId === input.batchId)) {
        return [
            ...run.batches,
            {
                batchId: input.batchId,
                commandIds: completedContinuation.effects.map(({ commandId }) => commandId),
                status: 'committed',
                receiptIdentity: input.receiptIdentity,
            },
        ];
    }
    return run.batches.map((batch) => {
        if (batch.batchId !== input.batchId) {
            return batch;
        }
        return { ...batch, status: 'committed', receiptIdentity: input.receiptIdentity };
    });
}

function buildCompletedPendingEffectRun(params: {
    run: AgentRun;
    input: { batchId: string; receiptIdentity: string };
    completedAt: number;
    completedContinuation: AgentRun['pendingEffectContinuations'][number];
    pendingEffectContinuations: AgentRun['pendingEffectContinuations'];
    steps: AgentRun['saga']['steps'];
}): AgentRun {
    const { run, input, completedAt, completedContinuation, pendingEffectContinuations, steps } = params;
    const hasRecoveryObligation = hasPendingEffectRecoveryObligation(
        run,
        pendingEffectContinuations,
        steps,
        input.batchId
    );
    const priorLedgerEntry =
        run.receipts.find((receipt) => receipt.workId === input.batchId) ??
        run.committedWork.find((work) => work.workId === input.batchId);
    const completedLedgerEntry = {
        workId: input.batchId,
        receiptIdentity: input.receiptIdentity,
        revertGroupId: priorLedgerEntry?.revertGroupId ?? null,
        committedAt: priorLedgerEntry?.committedAt ?? completedAt,
    };
    const batches = completedPendingEffectBatches(run, input, completedContinuation);
    return trackActiveSince(
        run,
        {
            ...run,
            updatedAt: completedAt,
            phase: reduceAgentRunTransition(run.phase, {
                type: 'pending-effect-completed',
                hasRecoveryObligation,
            }),
            batches,
            receipts: [...run.receipts.filter((receipt) => receipt.workId !== input.batchId), completedLedgerEntry],
            committedWork: [...run.committedWork.filter((work) => work.workId !== input.batchId), completedLedgerEntry],
            pendingEffectContinuations,
            manualResume: manualResumeForPendingEffect(run, hasRecoveryObligation),
            saga: { schemaVersion: 1, steps },
        },
        completedAt
    );
}

function completeAgentRunPendingEffectContinuation(input: {
    runId: string;
    batchId: string;
    receiptIdentity: string;
    completedAt?: number;
}): AgentRun | null {
    const completedAt = input.completedAt ?? Date.now();
    const state = readAgentRunState();
    const completedRecovery = getPendingEffectRecoveryLedger(state).find((recovery) =>
        isPendingEffectRecovery(recovery, input)
    );
    const pendingEffectRecoveryLedger = getPendingEffectRecoveryLedger(state).filter(
        (recovery) => !isPendingEffectRecovery(recovery, input)
    );
    const index = state.runs.findIndex((run) => run.runId === input.runId);
    const storedRun = state.runs[index];
    if (storedRun === undefined) {
        if (!completedRecovery) {
            throw new Error(`Unknown pending effect continuation: ${input.batchId}`);
        }
        persistAgentRunState(withPendingEffectRecoveryLedger(state, pendingEffectRecoveryLedger), completedAt);
        return null;
    }
    const run = structuredClone(storedRun);
    const completedContinuation =
        run.pendingEffectContinuations.find((continuation) => continuation.batchId === input.batchId) ??
        completedRecovery;
    if (!completedContinuation) {
        if (hasExactlySettledPendingEffectContinuation(run, input)) {
            persistAgentRunState(state, completedAt);
            return structuredClone(run);
        }
        throw new Error(`Unknown pending effect continuation: ${input.batchId}`);
    }
    const pendingEffectContinuations = run.pendingEffectContinuations.filter(
        (continuation) => continuation.batchId !== input.batchId
    );
    const steps = completedPendingEffectSteps(run, input, completedAt);
    const next = buildCompletedPendingEffectRun({
        run,
        input,
        completedAt,
        completedContinuation,
        pendingEffectContinuations,
        steps,
    });
    const runs = [...state.runs];
    runs[index] = requireAdmittedAgentRun(next);
    persistAgentRunState(withPendingEffectRecoveryLedger({ ...state, runs }, pendingEffectRecoveryLedger), completedAt);
    return structuredClone(next);
}

function persistPendingEffectReviewState(
    nextState: ReturnType<typeof readAgentRunState>,
    restoreState: ReturnType<typeof readAgentRunState>,
    settledAt: number
): void {
    try {
        persistAgentRunState(nextState, settledAt);
    } catch (error) {
        try {
            persistAgentRunState(restoreState, settledAt);
        } catch (restoreError) {
            void restoreError;
        }
        throw error;
    }
}

function settlePendingEffectReviewWithoutRun(
    state: AgentRunState,
    input: { runId: string; batchId: string; receiptIdentity: string; sourceRevision: string },
    settledAt: number
): null {
    const matchingRecoveries = getPendingEffectRecoveryLedger(state).filter(
        (candidate) => candidate.runId === input.runId && candidate.batchId === input.batchId
    );
    const recovery = matchingRecoveries[0];
    if (
        matchingRecoveries.length !== 1 ||
        !recovery ||
        recovery.checkpoint !== 'durable' ||
        recovery.receiptIdentity !== input.receiptIdentity ||
        recovery.sourceRevision !== input.sourceRevision ||
        recovery.recovery !== 'manual-repair' ||
        recovery.effects.length === 0 ||
        recovery.effects.some(
            (effect) =>
                effect.kind !== 'external-effect' ||
                effect.operation !== 'renderProjectSections' ||
                effect.remediation !== 'manual-repair'
        )
    ) {
        throw new Error('The exact manual-review obligation is stale or unavailable.');
    }
    const pendingEffectRecoveryLedger = getPendingEffectRecoveryLedger(state).filter(
        (candidate) => candidate !== recovery
    );
    persistPendingEffectReviewState(
        withPendingEffectRecoveryLedger(state, pendingEffectRecoveryLedger),
        state,
        settledAt
    );
    return null;
}

function isExactPendingEffectManualReview(
    continuation: NonNullable<AgentRun['pendingEffectContinuations'][number]> | undefined,
    recovery: AgentRunPendingEffectRecovery | undefined,
    input: { receiptIdentity: string; sourceRevision: string }
): continuation is NonNullable<AgentRun['pendingEffectContinuations'][number]> {
    if (!continuation) {
        return false;
    }
    if (!recovery) {
        return false;
    }
    if (!hasSamePendingEffectManualReviewBinding(continuation, recovery)) {
        return false;
    }
    if (continuation.receiptIdentity !== input.receiptIdentity) {
        return false;
    }
    if (recovery.receiptIdentity !== input.receiptIdentity) {
        return false;
    }
    if (continuation.recovery !== 'manual-repair') {
        return false;
    }
    if (continuation.sourceRevision !== input.sourceRevision) {
        return false;
    }
    return !continuation.effects.some(
        (effect) =>
            effect.kind !== 'external-effect' ||
            effect.operation !== 'renderProjectSections' ||
            effect.remediation !== 'manual-repair'
    );
}

function reviewedPendingEffectSteps(
    run: AgentRun,
    targetStepIds: Set<string>,
    disposition: 'accepted' | 'discarded' | 'missing-evidence',
    settledAt: number
): AgentRun['saga']['steps'] {
    return run.saga.steps.map((step) => {
        if (!targetStepIds.has(step.stepId)) {
            return step;
        }
        return {
            ...step,
            state: 'reviewed' as const,
            manualReviewDisposition: disposition,
            updatedAt: settledAt,
        };
    });
}

function hasPendingEffectReviewObligation(
    run: AgentRun,
    pendingEffectContinuations: AgentRun['pendingEffectContinuations'],
    steps: AgentRun['saga']['steps'],
    remainingManualResumeWorkIds: string[]
): boolean {
    if (hasUnsettledPendingEffectSagaStep(steps)) {
        return true;
    }
    if (pendingEffectContinuations.length > 0) {
        return true;
    }
    if (run.workLeases.some((lease) => lease.terminalState === null)) {
        return true;
    }
    if (run.temporaryAssets.some((asset) => asset.status !== 'released')) {
        return true;
    }
    return remainingManualResumeWorkIds.length > 0;
}

function manualResumeAfterPendingEffectReview(
    run: AgentRun,
    remainingManualResumeWorkIds: string[]
): AgentRun['manualResume'] {
    if (remainingManualResumeWorkIds.length > 0) {
        return { ...run.manualResume, required: true, workIds: remainingManualResumeWorkIds };
    }
    return { required: false, reason: null, workIds: [], requiredAt: null };
}

function buildSettledPendingEffectRun(params: {
    run: AgentRun;
    settledAt: number;
    pendingEffectContinuations: AgentRun['pendingEffectContinuations'];
    steps: AgentRun['saga']['steps'];
    remainingManualResumeWorkIds: string[];
}): AgentRun {
    const { run, settledAt, pendingEffectContinuations, steps, remainingManualResumeWorkIds } = params;
    const hasRecoveryObligation = hasPendingEffectReviewObligation(
        run,
        pendingEffectContinuations,
        steps,
        remainingManualResumeWorkIds
    );
    return trackActiveSince(
        run,
        {
            ...run,
            updatedAt: settledAt,
            phase: reduceAgentRunTransition(run.phase, { type: 'pending-effect-completed', hasRecoveryObligation }),
            pendingEffectContinuations,
            manualResume: manualResumeAfterPendingEffectReview(run, remainingManualResumeWorkIds),
            saga: { schemaVersion: 1, steps },
        } satisfies AgentRun,
        settledAt
    );
}

function settleAgentRunPendingEffectManualReview(input: {
    runId: string;
    batchId: string;
    receiptIdentity: string;
    sourceRevision: string;
    disposition: 'accepted' | 'discarded' | 'missing-evidence';
    settledAt?: number;
}): AgentRun | null {
    const settledAt = input.settledAt ?? Date.now();
    const state = readAgentRunState();
    const runIndex = state.runs.findIndex((run) => run.runId === input.runId);
    const run = state.runs[runIndex];
    if (run === undefined) {
        return settlePendingEffectReviewWithoutRun(state, input, settledAt);
    }
    const continuation = run.pendingEffectContinuations.find((candidate) => candidate.batchId === input.batchId);
    const recovery = getPendingEffectRecoveryLedger(state).find((candidate) =>
        isPendingEffectRecovery(candidate, input)
    );
    if (!isExactPendingEffectManualReview(continuation, recovery, input)) {
        throw new Error('The exact manual-review obligation is stale or unavailable.');
    }
    const targetStepIds = getExactPendingEffectManualReviewSagaStepIds(run, continuation);
    if (!targetStepIds) {
        throw new Error('The exact manual-review obligation is stale or unavailable.');
    }
    const pendingEffectContinuations = run.pendingEffectContinuations.filter(
        (candidate) => candidate.batchId !== input.batchId
    );
    const steps = reviewedPendingEffectSteps(run, targetStepIds, input.disposition, settledAt);
    const remainingManualResumeWorkIds = run.manualResume.workIds.filter((workId) => workId !== input.batchId);
    const next = buildSettledPendingEffectRun({
        run,
        settledAt,
        pendingEffectContinuations,
        steps,
        remainingManualResumeWorkIds,
    });
    const admitted = requireAdmittedAgentRun(next);
    const runs = [...state.runs];
    runs[runIndex] = admitted;
    const pendingEffectRecoveryLedger = getPendingEffectRecoveryLedger(state).filter(
        (candidate) => !isPendingEffectRecovery(candidate, input)
    );
    persistPendingEffectReviewState(
        withPendingEffectRecoveryLedger({ ...state, runs }, pendingEffectRecoveryLedger),
        state,
        settledAt
    );
    return structuredClone(admitted);
}

export const pendingEffectManualReviewFunctions = {
    requireAgentRunPendingEffectManualRepair,
    completeAgentRunPendingEffectContinuation,
    settleAgentRunPendingEffectManualReview,
    hasExactlySettledPendingEffectContinuation,
    recordAgentRunSagaCompensation,
    recordAgentRunCommittedWork,
} as const;
