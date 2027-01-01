import { hasRemainingScheduledBatches } from '../../models/AgentRun';
import { reduceAgentRunTransition } from '../agentRequestOrchestration/reduceAgentRunTransition';

import { runFoundationFunctions } from './runFoundation';

import type { AgentRun, AgentRunSagaStep } from '../../models/AgentRun';

const { updateAgentRun } = runFoundationFunctions;

function hasExactSettledEntry(
    entries: readonly { workId: string; receiptIdentity: string }[],
    input: { batchId: string; receiptIdentity: string }
): boolean {
    const matches = entries.filter(({ workId }) => workId === input.batchId);
    return matches.length === 1 && matches[0]?.receiptIdentity === input.receiptIdentity;
}

function hasExactlySettledPendingEffectContinuation(
    run: AgentRun,
    input: { batchId: string; receiptIdentity: string }
): boolean {
    const batches = run.batches.filter(({ batchId }) => batchId === input.batchId);
    const sagaSteps = run.saga.steps.filter(
        (step) => step.owner === 'external-effect' && step.workId === input.batchId
    );
    return (
        run.pendingEffectContinuations.every(({ batchId }) => batchId !== input.batchId) &&
        hasExactSettledEntry(run.receipts, input) &&
        hasExactSettledEntry(run.committedWork, input) &&
        batches.length === 1 &&
        batches[0]?.status === 'committed' &&
        batches[0].receiptIdentity === input.receiptIdentity &&
        sagaSteps.length === 1 &&
        sagaSteps[0]?.state === 'committed' &&
        sagaSteps[0].receiptIdentity === input.receiptIdentity
    );
}

function recordAgentRunSagaCompensation(input: {
    runId: string;
    stepId: string;
    state: Extract<AgentRunSagaStep['state'], 'compensated' | 'uncompensated' | 'manual-repair'>;
    error?: string;
    recordedAt?: number;
}): AgentRun {
    const recordedAt = input.recordedAt ?? Date.now();
    return updateAgentRun(input.runId, recordedAt, (run) => {
        const step = run.saga.steps.find((candidate) => candidate.stepId === input.stepId);
        if (!step) {
            throw new Error(`Unknown agent saga step: ${input.stepId}`);
        }
        return {
            ...run,
            saga: {
                schemaVersion: 1,
                steps: run.saga.steps.map((candidate) => {
                    if (candidate.stepId !== input.stepId) {
                        return candidate;
                    }
                    return {
                        ...candidate,
                        state: input.state,
                        compensation: {
                            ...candidate.compensation,
                            attempts: candidate.compensation.attempts + 1,
                            lastError: input.error ?? null,
                        },
                        updatedAt: recordedAt,
                    };
                }),
            },
        };
    });
}

function recordAgentRunCommittedWork(input: {
    runId: string;
    workId: string;
    receiptIdentity: string;
    revertGroupId?: string;
    committedRevision?: string;
    renderJobIds?: string[];
    analysisIds?: string[];
    completesRun?: boolean;
    committedAt?: number;
}): AgentRun {
    const committedAt = input.committedAt ?? Date.now();
    return updateAgentRun(input.runId, committedAt, (run) => {
        const committedWork = {
            workId: input.workId,
            receiptIdentity: input.receiptIdentity,
            revertGroupId: input.revertGroupId ?? null,
            committedAt,
        };
        const receipts = [...run.receipts.filter((receipt) => receipt.workId !== input.workId), committedWork];
        const renderJobIds = input.renderJobIds ?? [];
        const analysisIds = input.analysisIds ?? [];
        const hasUnsettledExternalSagaStep = run.saga.steps.some(
            (step) =>
                step.state === 'pending' ||
                step.state === 'external-pending' ||
                step.state === 'uncompensated' ||
                step.state === 'manual-repair'
        );
        const phase = reduceAgentRunTransition(run.phase, {
            type: 'work-committed',
            completesRun: input.completesRun !== false && !hasRemainingScheduledBatches(run),
            hasUnsettledExternalSagaStep,
        });
        return {
            ...run,
            phase,
            revisions: {
                ...run.revisions,
                committed: input.committedRevision ?? run.revisions.committed,
            },
            receipts,
            renders: [
                ...run.renders.filter((artifact) => !renderJobIds.includes(artifact.artifactId)),
                ...renderJobIds.map((artifactId) => ({
                    artifactId,
                    workId: input.workId,
                    status: 'completed' as const,
                    summary: null,
                })),
            ],
            analyses: [
                ...run.analyses.filter((artifact) => !analysisIds.includes(artifact.artifactId)),
                ...analysisIds.map((artifactId) => ({
                    artifactId,
                    workId: input.workId,
                    status: 'completed' as const,
                    summary: null,
                })),
            ],
            batches: run.batches.map((batch) => {
                if (batch.batchId !== input.workId) {
                    return batch;
                }
                return { ...batch, status: 'committed', receiptIdentity: input.receiptIdentity };
            }),
            committedWork: [...run.committedWork.filter((work) => work.workId !== input.workId), committedWork],
        };
    });
}

export const pendingEffectReviewCompletionFunctions = {
    hasExactlySettledPendingEffectContinuation,
    recordAgentRunSagaCompensation,
    recordAgentRunCommittedWork,
} as const;
