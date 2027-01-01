import { trackActiveSince } from '../../models/AgentRun';
import { persistAgentRunState, readAgentRunState } from '../../stores/agentRunStore';
import { reduceAgentRunTransition } from '../agentRequestOrchestration/reduceAgentRunTransition';
import { cloneExactPendingEffectContinuation } from '../cloneExactPendingEffectContinuation';
import { requireAdmittedAgentRun } from '../requireAdmittedAgentRun';

import { runFoundationFunctions } from './runFoundation';
import { runReceiptSagaFunctions } from './runReceiptSaga';

import type { AgentRun, AgentRunPendingEffectContinuation, AgentRunPendingEffectRecovery } from '../../models/AgentRun';

const { getPendingEffectRecoveryLedger, isPendingEffectRecovery, withPendingEffectRecoveryLedger } =
    runFoundationFunctions;
const { projectManualRenderRepairSagaSteps } = runReceiptSagaFunctions;

function recordAgentRunPendingEffectContinuation(input: {
    runId: string;
    continuation: AgentRunPendingEffectContinuation;
    recordedAt?: number;
}): AgentRun | null {
    const recordedAt = input.recordedAt ?? Date.now();
    const state = readAgentRunState();
    const clonedContinuation = cloneExactPendingEffectContinuation(input.continuation);
    const continuation = {
        ...clonedContinuation,
        recovery: clonedContinuation.effects.some(({ remediation }) => remediation === 'manual-repair')
            ? 'manual-repair'
            : clonedContinuation.recovery,
    } satisfies AgentRunPendingEffectContinuation;
    const existingRecovery = getPendingEffectRecoveryLedger(state).find((recovery) =>
        isPendingEffectRecovery(recovery, { runId: input.runId, batchId: continuation.batchId })
    );
    const pendingEffectRecoveryLedger: AgentRunPendingEffectRecovery[] = [
        ...getPendingEffectRecoveryLedger(state).filter(
            (recovery) => !isPendingEffectRecovery(recovery, { runId: input.runId, batchId: continuation.batchId })
        ),
        { ...structuredClone(continuation), runId: input.runId, checkpoint: 'durable' as const },
    ];
    const index = state.runs.findIndex((run) => run.runId === input.runId);
    const current = state.runs[index];
    if (current === undefined) {
        if (existingRecovery) {
            persistAgentRunState(withPendingEffectRecoveryLedger(state, pendingEffectRecoveryLedger), recordedAt);
            return null;
        }
        throw new Error(`Unknown agent run: ${input.runId}`);
    }
    const next = trackActiveSince(
        current,
        {
            ...current,
            updatedAt: recordedAt,
            phase: reduceAgentRunTransition(current.phase, {
                type: 'pending-effect-recorded',
                hasCommittedWork: current.committedWork.length > 0,
            }),
            pendingEffectContinuations: [
                ...current.pendingEffectContinuations.filter((candidate) => candidate.batchId !== continuation.batchId),
                continuation,
            ],
            saga: {
                schemaVersion: 1,
                steps: projectManualRenderRepairSagaSteps(current, continuation, recordedAt),
            },
        } satisfies AgentRun,
        recordedAt
    );
    const runs = [...state.runs];
    runs[index] = requireAdmittedAgentRun(next);
    persistAgentRunState(withPendingEffectRecoveryLedger({ ...state, runs }, pendingEffectRecoveryLedger), recordedAt);
    return structuredClone(next);
}

function prepareAgentRunPendingEffectContinuation(input: {
    runId: string;
    continuation: AgentRunPendingEffectContinuation;
}): void {
    const state = readAgentRunState();
    const existing = getPendingEffectRecoveryLedger(state).find((recovery) =>
        isPendingEffectRecovery(recovery, { runId: input.runId, batchId: input.continuation.batchId })
    );
    if (existing?.checkpoint === 'durable') {
        return;
    }
    const pendingEffectRecoveryLedger = [
        ...getPendingEffectRecoveryLedger(state).filter(
            (recovery) =>
                !isPendingEffectRecovery(recovery, {
                    runId: input.runId,
                    batchId: input.continuation.batchId,
                })
        ),
        { ...structuredClone(input.continuation), runId: input.runId, checkpoint: 'prepared' as const },
    ];
    persistAgentRunState(withPendingEffectRecoveryLedger(state, pendingEffectRecoveryLedger));
}

function discardPreparedAgentRunPendingEffectContinuation(input: { runId: string; batchId: string }): void {
    const state = readAgentRunState();
    const pendingEffectRecoveryLedger = getPendingEffectRecoveryLedger(state).filter(
        (recovery) => !isPendingEffectRecovery(recovery, input) || recovery.checkpoint !== 'prepared'
    );
    if (pendingEffectRecoveryLedger.length === getPendingEffectRecoveryLedger(state).length) {
        return;
    }
    persistAgentRunState(withPendingEffectRecoveryLedger(state, pendingEffectRecoveryLedger));
}

function getAgentRunPendingEffectRecovery(input: {
    runId: string;
    batchId: string;
}): AgentRunPendingEffectRecovery | null {
    const recovery = getPendingEffectRecoveryLedger(readAgentRunState()).find((candidate) =>
        isPendingEffectRecovery(candidate, input)
    );
    return recovery ? structuredClone(recovery) : null;
}

function failAgentRunPendingEffectContinuation(input: {
    runId: string;
    batchId: string;
    reason: string;
    failedAt?: number;
}): AgentRun | null {
    const failedAt = input.failedAt ?? Date.now();
    const state = readAgentRunState();
    const pendingEffectRecoveryLedger = getPendingEffectRecoveryLedger(state).map((recovery) =>
        isPendingEffectRecovery(recovery, input) ? { ...recovery, lastError: input.reason } : recovery
    );
    const index = state.runs.findIndex((run) => run.runId === input.runId);
    const current = state.runs[index];
    if (current === undefined) {
        persistAgentRunState(withPendingEffectRecoveryLedger(state, pendingEffectRecoveryLedger), failedAt);
        return null;
    }
    const runs = [...state.runs];
    const next = {
        ...current,
        updatedAt: failedAt,
        pendingEffectContinuations: current.pendingEffectContinuations.map((continuation) =>
            continuation.batchId === input.batchId ? { ...continuation, lastError: input.reason } : continuation
        ),
    };
    runs[index] = requireAdmittedAgentRun(next);
    persistAgentRunState(withPendingEffectRecoveryLedger({ ...state, runs }, pendingEffectRecoveryLedger), failedAt);
    return structuredClone(next);
}

export const pendingEffectContinuationFunctions = {
    recordAgentRunPendingEffectContinuation,
    prepareAgentRunPendingEffectContinuation,
    discardPreparedAgentRunPendingEffectContinuation,
    getAgentRunPendingEffectRecovery,
    failAgentRunPendingEffectContinuation,
} as const;
