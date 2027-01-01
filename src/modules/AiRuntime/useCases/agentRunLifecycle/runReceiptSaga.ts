import { hasRemainingScheduledBatches, trackActiveSince } from '../../models/AgentRun';
import { getPendingEffectRecoveryPolicy } from '../../models/GetPendingEffectRecoveryPolicy';
import { persistAgentRunState, readAgentRunState } from '../../stores/agentRunStore';
import { reduceAgentRunTransition } from '../agentRequestOrchestration/reduceAgentRunTransition';
import { projectAgentRunReceiptSaga } from '../projectAgentRunReceiptSaga';
import { requireAdmittedAgentRun } from '../requireAdmittedAgentRun';

import { runFoundationFunctions } from './runFoundation';

import type {
    AgentRun,
    AgentRunError,
    AgentRunPendingEffect,
    AgentRunPendingEffectContinuation,
    AgentRunPendingEffectRecovery,
    AgentRunSagaStep,
} from '../../models/AgentRun';
import type { AgentRunReceiptSagaInput } from '../projectAgentRunReceiptSaga';

const { getPendingEffectRecoveryLedger, isPendingEffectRecovery, updateAgentRun, withPendingEffectRecoveryLedger } =
    runFoundationFunctions;

function isReconcilableExternalEffect(effect: AgentRunPendingEffect): boolean {
    return effect.kind === 'external-effect' && effect.remediation !== 'manual-repair';
}

function isSectionRenderEffect(effect: AgentRunPendingEffect): boolean {
    return effect.kind === 'external-effect' && effect.operation === 'renderProjectSections';
}

function resolveBoundContinuationReason(
    continuation: AgentRunPendingEffectContinuation,
    isPreparedPlaceholder: boolean,
    sourceRevision: string | undefined
): string | null {
    if (!isPreparedPlaceholder) {
        return continuation.lastError;
    }
    return getPendingEffectRecoveryPolicy(continuation.effects, sourceRevision === undefined ? {} : { sourceRevision })
        .reason;
}

type ReceiptSagaProjection = ReturnType<typeof projectAgentRunReceiptSaga>;
type PendingEffectContinuationSource = AgentRunPendingEffectContinuation | AgentRunPendingEffectRecovery | undefined;

function hasSettledExactManualReview(
    run: AgentRun,
    projectedExternalSteps: AgentRunSagaStep[],
    receiptIdentity: string
): boolean {
    if (projectedExternalSteps.length === 0) {
        return false;
    }
    return projectedExternalSteps.every((step) => {
        const existing = run.saga.steps.filter((candidate) => candidate.stepId === step.stepId);
        if (existing.length !== 1) {
            return false;
        }
        const match = existing[0];
        if (!match) {
            return false;
        }
        return (
            match.receiptIdentity === receiptIdentity &&
            match.state === 'reviewed' &&
            match.manualReviewDisposition !== undefined
        );
    });
}

function projectReceiptSagaSteps(
    run: AgentRun,
    projection: ReceiptSagaProjection,
    manualRecovery: PendingEffectContinuationSource,
    hasSettledExactReview: boolean
): AgentRunSagaStep[] {
    const projectedSagaSteps = projection.sagaSteps.map((step) => {
        if (hasSettledExactReview && step.owner === 'external-effect' && step.workId === projection.work.workId) {
            const existingStep = run.saga.steps.find((candidate) => candidate.stepId === step.stepId);
            if (existingStep) {
                return structuredClone(existingStep);
            }
        }
        if (!manualRecovery || step.owner !== 'external-effect' || step.workId !== projection.work.workId) {
            return step;
        }
        const existingManualStep = run.saga.steps.find(
            (candidate) => candidate.stepId === step.stepId && candidate.state === 'manual-repair'
        );
        if (existingManualStep) {
            return structuredClone(existingManualStep);
        }
        return { ...step, state: 'manual-repair' as const };
    });
    for (const step of projectedSagaSteps) {
        const existing = run.saga.steps.find((candidate) => candidate.stepId === step.stepId);
        if (existing && existing.order !== step.order) {
            throw new Error(`Agent saga step order changed: ${step.stepId}`);
        }
    }
    return [
        ...run.saga.steps.filter((step) => !projectedSagaSteps.some((next) => next.stepId === step.stepId)),
        ...projectedSagaSteps.map((step) => structuredClone(step)),
    ].sort((left, right) => left.order - right.order);
}

function retainsWithdrawnRevision(
    existingContinuation: PendingEffectContinuationSource,
    isPreparedPlaceholder: boolean,
    continuation: AgentRunPendingEffectContinuation
): boolean {
    return (
        existingContinuation !== undefined &&
        !isPreparedPlaceholder &&
        continuation.effects.some(isReconcilableExternalEffect)
    );
}

function requiresExactRenderRevision(
    retainsWithdrawn: boolean,
    continuation: AgentRunPendingEffectContinuation
): boolean {
    return (
        !retainsWithdrawn &&
        continuation.sourceRevision === undefined &&
        continuation.effects.length > 0 &&
        continuation.effects.every(isSectionRenderEffect)
    );
}

function bindPendingEffectContinuation(
    continuation: AgentRunPendingEffectContinuation,
    existingContinuation: PendingEffectContinuationSource,
    isPreparedPlaceholder: boolean,
    projection: ReceiptSagaProjection
): AgentRunPendingEffectContinuation {
    const retainsWithdrawn = retainsWithdrawnRevision(existingContinuation, isPreparedPlaceholder, continuation);
    const requiresExactRevision = requiresExactRenderRevision(retainsWithdrawn, continuation);
    let sourceRevision = continuation.sourceRevision;
    if (requiresExactRevision) {
        sourceRevision = projection.work.committedRevision;
    }
    const bound: AgentRunPendingEffectContinuation = {
        authority: continuation.authority,
        batchId: continuation.batchId,
        effects: continuation.effects,
        lastError: continuation.lastError,
        receiptIdentity: continuation.receiptIdentity,
        recovery: continuation.recovery,
        serializedBatch: continuation.serializedBatch,
    };
    if (requiresExactRevision) {
        bound.lastError = resolveBoundContinuationReason(continuation, isPreparedPlaceholder, sourceRevision);
    }
    if (sourceRevision !== undefined) {
        bound.sourceRevision = sourceRevision;
    }
    return bound;
}

function applyProjectedPendingEffectState(input: {
    run: AgentRun;
    pendingEffectRecoveryLedger: AgentRunPendingEffectRecovery[];
    projection: ReceiptSagaProjection;
    existingContinuation: PendingEffectContinuationSource;
    matchingRecovery: AgentRunPendingEffectRecovery | undefined;
    hasSettledExactReview: boolean;
}): {
    pendingEffectContinuations: AgentRun['pendingEffectContinuations'];
    pendingEffectRecoveryLedger: AgentRunPendingEffectRecovery[];
} {
    const {
        run,
        pendingEffectRecoveryLedger,
        projection,
        existingContinuation,
        matchingRecovery,
        hasSettledExactReview,
    } = input;
    if (projection.pendingEffectContinuation && !hasSettledExactReview) {
        let continuation: AgentRunPendingEffectContinuation;
        if (existingContinuation) {
            continuation = structuredClone(existingContinuation);
        } else {
            continuation = structuredClone(projection.pendingEffectContinuation);
        }
        const isPreparedPlaceholder = matchingRecovery?.checkpoint === 'prepared';
        const continuationWithoutRecoveryIdentity = bindPendingEffectContinuation(
            continuation,
            existingContinuation,
            isPreparedPlaceholder,
            projection
        );
        return {
            pendingEffectContinuations: [
                ...run.pendingEffectContinuations.filter((candidate) => candidate.batchId !== projection.work.workId),
                continuationWithoutRecoveryIdentity,
            ],
            pendingEffectRecoveryLedger: [
                ...pendingEffectRecoveryLedger.filter(
                    (recovery) =>
                        !isPendingEffectRecovery(recovery, { runId: run.runId, batchId: projection.work.workId })
                ),
                {
                    ...continuationWithoutRecoveryIdentity,
                    runId: run.runId,
                    checkpoint: 'durable' as const,
                },
            ],
        };
    }
    if (projection.completesPendingEffectContinuation || hasSettledExactReview) {
        return {
            pendingEffectContinuations: run.pendingEffectContinuations.filter(
                (continuation) => continuation.batchId !== projection.work.workId
            ),
            pendingEffectRecoveryLedger: pendingEffectRecoveryLedger.filter(
                (recovery) => !isPendingEffectRecovery(recovery, { runId: run.runId, batchId: projection.work.workId })
            ),
        };
    }
    return {
        pendingEffectContinuations: run.pendingEffectContinuations,
        pendingEffectRecoveryLedger,
    };
}

function hasUnsettledExternalSagaStep(steps: AgentRunSagaStep[]): boolean {
    return steps.some(
        (step) =>
            step.state === 'pending' ||
            step.state === 'external-pending' ||
            step.state === 'uncompensated' ||
            step.state === 'manual-repair'
    );
}

function hasReceiptSagaRecoveryObligation(
    run: AgentRun,
    pendingEffectContinuations: AgentRun['pendingEffectContinuations'],
    hasUnsettledStep: boolean,
    workId: string
): boolean {
    if (hasUnsettledStep) {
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
    return run.manualResume.required && run.manualResume.workIds.some((candidate) => candidate !== workId);
}

function buildReceiptSagaRun(input: {
    run: AgentRun;
    projection: ReceiptSagaProjection;
    phase: AgentRun['phase'];
    sagaSteps: AgentRunSagaStep[];
    pendingEffectContinuations: AgentRun['pendingEffectContinuations'];
    manualResume: AgentRun['manualResume'];
}): AgentRun {
    const { run, projection, phase, sagaSteps, pendingEffectContinuations, manualResume } = input;
    const committedWork = {
        workId: projection.work.workId,
        receiptIdentity: projection.work.receiptIdentity,
        revertGroupId: projection.work.revertGroupId,
        committedAt: projection.recordedAt,
    };
    return {
        ...run,
        updatedAt: projection.recordedAt,
        phase,
        revisions: {
            ...run.revisions,
            committed: projection.work.committedRevision ?? run.revisions.committed,
        },
        receipts: [...run.receipts.filter((receipt) => receipt.workId !== projection.work.workId), committedWork],
        renders: [
            ...run.renders.filter((artifact) => !projection.work.renderJobIds.includes(artifact.artifactId)),
            ...projection.work.renderJobIds.map((artifactId) => ({
                artifactId,
                workId: projection.work.workId,
                status: 'completed' as const,
                summary: null,
            })),
        ],
        analyses: [
            ...run.analyses.filter((artifact) => !projection.work.analysisIds.includes(artifact.artifactId)),
            ...projection.work.analysisIds.map((artifactId) => ({
                artifactId,
                workId: projection.work.workId,
                status: 'completed' as const,
                summary: null,
            })),
        ],
        batches: run.batches.map((batch) => {
            if (batch.batchId !== projection.work.workId) {
                return batch;
            }
            return { ...batch, status: 'committed', receiptIdentity: projection.work.receiptIdentity };
        }),
        committedWork: [...run.committedWork.filter((work) => work.workId !== projection.work.workId), committedWork],
        pendingEffectContinuations,
        manualResume,
        saga: { schemaVersion: 1, steps: sagaSteps },
    };
}

function applyAgentRunReceiptSagaProjection(
    run: AgentRun,
    pendingEffectRecoveryLedger: AgentRunPendingEffectRecovery[],
    projection: ReceiptSagaProjection
): { run: AgentRun; pendingEffectRecoveryLedger: AgentRunPendingEffectRecovery[] } {
    const matchingContinuation = run.pendingEffectContinuations.find(
        (continuation) => continuation.batchId === projection.work.workId
    );
    const matchingRecovery = pendingEffectRecoveryLedger.find((recovery) =>
        isPendingEffectRecovery(recovery, { runId: run.runId, batchId: projection.work.workId })
    );
    const existingContinuation = [matchingContinuation, matchingRecovery].find(
        (candidate) => candidate?.receiptIdentity === projection.receiptIdentity
    );
    const manualRecovery = existingContinuation?.recovery === 'manual-repair' ? existingContinuation : undefined;
    const projectedExternalSteps = projection.sagaSteps.filter(
        (step) => step.owner === 'external-effect' && step.workId === projection.work.workId
    );
    const hasSettledExactReview = hasSettledExactManualReview(run, projectedExternalSteps, projection.receiptIdentity);
    const sagaSteps = projectReceiptSagaSteps(run, projection, manualRecovery, hasSettledExactReview);
    const pendingEffectState = applyProjectedPendingEffectState({
        run,
        pendingEffectRecoveryLedger,
        projection,
        existingContinuation,
        matchingRecovery,
        hasSettledExactReview,
    });
    const pendingEffectContinuations = pendingEffectState.pendingEffectContinuations;
    const hasUnsettledStep = hasUnsettledExternalSagaStep(sagaSteps);
    let phase = reduceAgentRunTransition(run.phase, {
        type: 'work-committed',
        completesRun: projection.work.completesRun !== false && !hasRemainingScheduledBatches(run),
        hasUnsettledExternalSagaStep: hasUnsettledStep,
    });
    phase = reduceAgentRunTransition(phase, {
        type: 'saga-updated',
        hasUnsettledExternalStep: hasUnsettledStep,
        hasCommittedWork: true,
    });
    const hasRecoveryObligation = hasReceiptSagaRecoveryObligation(
        run,
        pendingEffectContinuations,
        hasUnsettledStep,
        projection.work.workId
    );
    if (projection.completesPendingEffectContinuation) {
        phase = reduceAgentRunTransition(phase, { type: 'pending-effect-completed', hasRecoveryObligation });
    }
    let manualResume = run.manualResume;
    if (projection.completesPendingEffectContinuation && !hasRecoveryObligation) {
        manualResume = { required: false, reason: null, workIds: [], requiredAt: null };
    }
    return {
        run: buildReceiptSagaRun({
            run,
            projection,
            phase,
            sagaSteps,
            pendingEffectContinuations,
            manualResume,
        }),
        pendingEffectRecoveryLedger: pendingEffectState.pendingEffectRecoveryLedger,
    };
}

function recordAgentRunReceiptSaga(input: AgentRunReceiptSagaInput): { effectsPending: boolean } {
    const state = readAgentRunState();
    const runIndex = state.runs.findIndex((run) => run.runId === input.runId);
    const run = state.runs[runIndex];
    if (run === undefined) {
        throw new Error(`Unknown agent run: ${input.runId}`);
    }
    const projection = projectAgentRunReceiptSaga({
        ...input,
        existingSagaSteps: run.saga.steps,
        hasPendingEffectRecovery:
            run.pendingEffectContinuations.some((continuation) => continuation.batchId === input.receipt.batchId) ||
            getPendingEffectRecoveryLedger(state).some((recovery) =>
                isPendingEffectRecovery(recovery, { runId: input.runId, batchId: input.receipt.batchId })
            ),
    });
    const applied = applyAgentRunReceiptSagaProjection(run, getPendingEffectRecoveryLedger(state), projection);
    const runs = [...state.runs];
    runs[runIndex] = requireAdmittedAgentRun(trackActiveSince(run, applied.run, projection.recordedAt));
    persistAgentRunState(
        withPendingEffectRecoveryLedger({ ...state, runs }, applied.pendingEffectRecoveryLedger),
        projection.recordedAt
    );
    return { effectsPending: projection.effectsPending };
}

function recordAgentRunCommittedRecoveryFailure(input: AgentRunReceiptSagaInput & { error: AgentRunError }): AgentRun {
    if (input.error.workId !== null) {
        throw new Error('Committed recovery failures cannot target the committed command batch.');
    }
    const state = readAgentRunState();
    const runIndex = state.runs.findIndex((run) => run.runId === input.runId);
    const run = state.runs[runIndex];
    if (run === undefined) {
        throw new Error(`Unknown agent run: ${input.runId}`);
    }
    const projection = projectAgentRunReceiptSaga({
        ...input,
        existingSagaSteps: run.saga.steps,
        hasPendingEffectRecovery:
            run.pendingEffectContinuations.some((continuation) => continuation.batchId === input.receipt.batchId) ||
            getPendingEffectRecoveryLedger(state).some((recovery) =>
                isPendingEffectRecovery(recovery, { runId: input.runId, batchId: input.receipt.batchId })
            ),
        recordedAt: input.error.occurredAt,
    });
    const applied = applyAgentRunReceiptSagaProjection(run, getPendingEffectRecoveryLedger(state), projection);
    const admitted = requireAdmittedAgentRun(
        trackActiveSince(
            run,
            {
                ...applied.run,
                phase: reduceAgentRunTransition(applied.run.phase, {
                    type: 'error-recorded',
                    terminal: true,
                    hasCommittedWork: true,
                }),
                errors: [...applied.run.errors, structuredClone(input.error)],
            },
            input.error.occurredAt
        )
    );
    const runs = [...state.runs];
    runs[runIndex] = admitted;
    persistAgentRunState(
        withPendingEffectRecoveryLedger({ ...state, runs }, applied.pendingEffectRecoveryLedger),
        input.error.occurredAt
    );
    return structuredClone(admitted);
}

/** Records only application-owned saga facts; external owners still perform effects and compensation. */
function recordAgentRunSagaStep(input: { runId: string; step: AgentRunSagaStep; recordedAt?: number }): AgentRun {
    const recordedAt = input.recordedAt ?? input.step.updatedAt;
    return updateAgentRun(input.runId, recordedAt, (run) => {
        const existing = run.saga.steps.find((step) => step.stepId === input.step.stepId);
        if (existing && existing.order !== input.step.order) {
            throw new Error(`Agent saga step order changed: ${input.step.stepId}`);
        }
        if (input.step.order < 0 || !Number.isInteger(input.step.order)) {
            throw new Error('Agent saga step order must be a non-negative integer');
        }
        const steps = [
            ...run.saga.steps.filter((step) => step.stepId !== input.step.stepId),
            structuredClone(input.step),
        ].sort((left, right) => left.order - right.order);
        const hasUnsettledExternalSagaStep = steps.some(
            (step) => step.state === 'pending' || step.state === 'external-pending' || step.state === 'uncompensated'
        );
        return {
            ...run,
            phase: reduceAgentRunTransition(run.phase, {
                type: 'saga-updated',
                hasUnsettledExternalStep: hasUnsettledExternalSagaStep,
                hasCommittedWork: run.committedWork.length > 0,
            }),
            saga: { schemaVersion: 1, steps },
        };
    });
}

function projectManualRenderRepairSagaSteps(
    run: AgentRun,
    continuation: AgentRunPendingEffectContinuation,
    recordedAt: number
): AgentRunSagaStep[] {
    const commandIds = [
        ...new Set(
            continuation.effects.flatMap((effect) => {
                if (
                    effect.kind === 'external-effect' &&
                    effect.operation === 'renderProjectSections' &&
                    effect.remediation === 'manual-repair'
                ) {
                    return [effect.commandId];
                }
                return [];
            })
        ),
    ];
    if (commandIds.length === 0) {
        return run.saga.steps;
    }
    const targetStepIds = new Set(commandIds.map((commandId) => `effect:${continuation.batchId}:${commandId}`));
    const projectedSteps = run.saga.steps
        .filter(
            (step, index, steps) =>
                !targetStepIds.has(step.stepId) || steps.findIndex(({ stepId }) => stepId === step.stepId) === index
        )
        .map((step): AgentRunSagaStep => {
            if (!targetStepIds.has(step.stepId)) {
                return step;
            }
            return {
                ...step,
                owner: 'external-effect',
                workId: continuation.batchId,
                receiptIdentity: continuation.receiptIdentity,
                state: 'manual-repair',
                compensation: { ...step.compensation, available: false },
                updatedAt: recordedAt,
            };
        });
    let nextOrder = projectedSteps.reduce((highest, step) => Math.max(highest, step.order), -1) + 1;
    for (const commandId of commandIds) {
        const stepId = `effect:${continuation.batchId}:${commandId}`;
        if (projectedSteps.some((step) => step.stepId === stepId)) {
            continue;
        }
        projectedSteps.push({
            stepId,
            order: nextOrder,
            owner: 'external-effect',
            workId: continuation.batchId,
            receiptIdentity: continuation.receiptIdentity,
            state: 'manual-repair',
            compensation: { available: false, attempts: 0, lastError: null },
            relatedArtifactIds: [],
            updatedAt: recordedAt,
        });
        nextOrder += 1;
    }
    return projectedSteps.toSorted((left, right) => left.order - right.order);
}

export const runReceiptSagaFunctions = {
    isReconcilableExternalEffect,
    isSectionRenderEffect,
    resolveBoundContinuationReason,
    applyAgentRunReceiptSagaProjection,
    recordAgentRunReceiptSaga,
    recordAgentRunCommittedRecoveryFailure,
    recordAgentRunSagaStep,
    projectManualRenderRepairSagaSteps,
} as const;
