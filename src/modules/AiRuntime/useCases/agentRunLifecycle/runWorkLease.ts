import { AGENT_RUN_TERMINAL_PHASES, hasRemainingScheduledBatches } from '../../models/AgentRun';
import { persistAgentRunState, readAgentRunState } from '../../stores/agentRunStore';
import { admitRecoveredAgentRuns } from '../admitRecoveredAgentRuns';
import { claimAgentRunWorkLease as claimWorkLease } from '../agentRequestOrchestration/claimAgentRunWorkLease';
import { recoverInterruptedAgentRunState as recoverInterruptedRunState } from '../agentRequestOrchestration/recoverInterruptedAgentRunState';
import { reduceAgentRunTransition } from '../agentRequestOrchestration/reduceAgentRunTransition';
import { retryAgentRunWorkLease as retryWorkLease } from '../agentRequestOrchestration/retryAgentRunWorkLease';
import { settleAgentRunWorkLease as settleWorkLease } from '../agentRequestOrchestration/settleAgentRunWorkLease';

import { runFoundationFunctions, SETTLED_BATCH_STATUSES } from './runFoundation';

import type { AgentRun, AgentRunPhase, AgentRunWorkOwnerKind, AgentRunWorkTerminalState } from '../../models/AgentRun';
import type { ClaimAgentRunWorkLeaseResult as ClaimWorkLeaseResult } from '../agentRequestOrchestration/claimAgentRunWorkLease';
import type { RetryAgentRunWorkLeaseResult as RetryWorkLeaseResult } from '../agentRequestOrchestration/retryAgentRunWorkLease';
import type { SettleAgentRunWorkLeaseResult as SettleWorkLeaseResult } from '../agentRequestOrchestration/settleAgentRunWorkLease';

const { assertNonEmpty, updateAgentRun, updateAgentRunIfPresent } = runFoundationFunctions;

function requireAgentRunManualResume(input: {
    runId: string;
    reason: string;
    workIds: string[];
    requiredAt?: number;
}): AgentRun {
    const requiredAt = input.requiredAt ?? Date.now();
    return updateAgentRun(input.runId, requiredAt, (run) => {
        if (AGENT_RUN_TERMINAL_PHASES.has(run.phase)) {
            throw new Error(`Terminal agent run cannot require resume: ${run.runId}`);
        }
        return {
            ...run,
            phase: reduceAgentRunTransition(run.phase, { type: 'manual-resume-required' }),
            manualResume: {
                required: true,
                reason: input.reason,
                workIds: [...new Set(input.workIds)],
                requiredAt,
            },
        };
    });
}

function claimAgentRunDecisionResume(input: { runId: string; attemptId: string; claimedAt?: number }): AgentRun {
    assertNonEmpty(input.attemptId, 'attemptId');
    return updateAgentRun(input.runId, input.claimedAt ?? Date.now(), (run) => {
        if (run.phase !== 'paused' || run.cancellation.requestedAt !== null || run.decision === null) {
            throw new Error('Agent run has no resumable decision.');
        }
        if (run.decision.selectedAlternativeId !== null || run.decision.resumeAttemptId !== null) {
            throw new Error('Agent run decision was already consumed or claimed.');
        }
        return { ...run, decision: { ...run.decision, resumeAttemptId: input.attemptId } };
    });
}

function releaseAgentRunDecisionResumeClaim(input: {
    runId: string;
    attemptId: string;
    releasedAt?: number;
}): AgentRun {
    return updateAgentRun(input.runId, input.releasedAt ?? Date.now(), (run) => {
        if (run.decision?.resumeAttemptId !== input.attemptId || run.decision.selectedAlternativeId !== null) {
            return run;
        }
        return { ...run, decision: { ...run.decision, resumeAttemptId: null } };
    });
}

function selectAgentRunDecisionAlternative(input: {
    runId: string;
    alternativeId: string;
    attemptId?: string;
    selectedAt?: number;
}): AgentRun {
    return updateAgentRun(input.runId, input.selectedAt ?? Date.now(), (run) => {
        if (run.phase !== 'paused' || run.cancellation.requestedAt !== null || run.decision === null) {
            throw new Error('Agent run has no resumable decision.');
        }
        if (run.decision.selectedAlternativeId !== null) {
            throw new Error('Agent run decision was already consumed.');
        }
        if (input.attemptId === undefined) {
            if (run.decision.resumeAttemptId !== null) {
                throw new Error('Agent run decision is not claimed by this replacement attempt.');
            }
        } else if (run.decision.resumeAttemptId !== input.attemptId) {
            throw new Error('Agent run decision is not claimed by this replacement attempt.');
        }
        if (!run.decision.alternatives.some((alternative) => alternative.id === input.alternativeId)) {
            throw new Error('Agent run decision alternative is unavailable.');
        }
        return {
            ...run,
            decision: { ...run.decision, selectedAlternativeId: input.alternativeId, resumeAttemptId: null },
            manualResume: { required: false, reason: null, workIds: [], requiredAt: null },
        };
    });
}

function cancelAgentRun(input: { runId: string; reason: string; requestedAt?: number }): AgentRun {
    const requestedAt = input.requestedAt ?? Date.now();
    return updateAgentRun(input.runId, requestedAt, (run) => {
        if (AGENT_RUN_TERMINAL_PHASES.has(run.phase)) {
            return run;
        }
        return {
            ...run,
            phase: reduceAgentRunTransition(run.phase, {
                type: 'cancellation-requested',
                hasCommittedWork: run.committedWork.length > 0,
            }),
            cancellation: {
                ...run.cancellation,
                generation: run.cancellation.generation + 1,
                requestedAt,
                reason: input.reason,
                consumerAcknowledgedAt: requestedAt,
            },
            batches: run.batches.map((batch) =>
                SETTLED_BATCH_STATUSES.has(batch.status) ? batch : { ...batch, status: 'cancelled' }
            ),
            workLeases: run.workLeases.map((lease) =>
                lease.terminalState === null ? { ...lease, terminalState: 'cancelled', settledAt: requestedAt } : lease
            ),
            temporaryAssets: run.temporaryAssets.map((asset) =>
                asset.status === 'live' ? { ...asset, status: 'cleanup-pending' } : asset
            ),
        };
    });
}

function acknowledgeAgentRunCancellation(input: {
    runId: string;
    level: 'consumer' | 'transport' | 'backend';
    acknowledgedAt?: number;
}): AgentRun {
    const acknowledgedAt = input.acknowledgedAt ?? Date.now();
    return updateAgentRun(input.runId, acknowledgedAt, (run) => {
        if (run.cancellation.requestedAt === null) {
            throw new Error(`Agent run cancellation was not requested: ${run.runId}`);
        }
        const cancellation = structuredClone(run.cancellation);
        if (input.level === 'consumer') {
            cancellation.consumerAcknowledgedAt = acknowledgedAt;
        } else if (input.level === 'transport') {
            cancellation.transportAcknowledgedAt = acknowledgedAt;
        } else {
            cancellation.backendAcknowledgedAt = acknowledgedAt;
        }
        return { ...run, cancellation };
    });
}

function recoverInterruptedAgentRunState(input?: { recoveredAt?: number }): { recoveredRunIds: string[] } {
    const recoveredAt = input?.recoveredAt ?? Date.now();
    const current = readAgentRunState();
    const recovery = admitRecoveredAgentRuns(current, recoverInterruptedRunState(current, recoveredAt));
    if (recovery.recoveredRunIds.length > 0) {
        persistAgentRunState(recovery.state, recoveredAt);
    }
    return { recoveredRunIds: recovery.recoveredRunIds };
}

export type ClaimAgentRunWorkLeaseResult = ClaimWorkLeaseResult | { status: 'missing-run' };

function claimAgentRunWorkLease(input: {
    runId: string;
    workId: string;
    ownerKind: AgentRunWorkOwnerKind;
    cleanupOwner: string;
    idempotencyKey: string;
    receiptIdentity: string;
    idempotent: boolean;
    retriable: boolean;
    operation?: 'read' | 'write';
    claimedAt?: number;
}): ClaimAgentRunWorkLeaseResult {
    const claimedAt = input.claimedAt ?? Date.now();
    let result: ClaimAgentRunWorkLeaseResult = { status: 'missing-run' };
    const updated = updateAgentRunIfPresent(input.runId, claimedAt, (run) => {
        const outcome = claimWorkLease({ ...input, run, claimedAt });
        result = outcome.result;
        return outcome.run;
    });
    return updated === null ? { status: 'missing-run' as const } : result;
}

export type RetryAgentRunWorkLeaseResult = RetryWorkLeaseResult | { status: 'missing-run' };

function retryAgentRunWorkLease(input: {
    runId: string;
    workId: string;
    ownerKind: AgentRunWorkOwnerKind;
    cleanupOwner: string;
    claimedAt?: number;
}): RetryAgentRunWorkLeaseResult {
    const claimedAt = input.claimedAt ?? Date.now();
    let result: RetryAgentRunWorkLeaseResult = { status: 'missing-run' };
    const updated = updateAgentRunIfPresent(input.runId, claimedAt, (run) => {
        const outcome = retryWorkLease({ ...input, run, claimedAt });
        result = outcome.result;
        return outcome.run;
    });
    return updated === null ? { status: 'missing-run' as const } : result;
}

export type SettleAgentRunWorkLeaseResult = SettleWorkLeaseResult | { status: 'missing-run' | 'missing-batch' };

export type AgentRunCommandTerminalOutcome = 'failed' | 'ambiguous' | 'no-op';

export const COMMAND_TERMINAL_OUTCOMES = {
    failed: {
        terminalState: 'failed',
        batchStatus: 'failed',
        phase: 'failed',
    },
    ambiguous: {
        terminalState: 'failed',
        batchStatus: 'failed',
        phase: 'partially-completed',
    },
    'no-op': {
        terminalState: 'completed',
        batchStatus: 'no-op',
        phase: 'completed',
    },
} as const satisfies Record<
    AgentRunCommandTerminalOutcome,
    {
        terminalState: AgentRunWorkTerminalState;
        batchStatus: 'failed' | 'no-op';
        phase: Extract<AgentRunPhase, 'completed' | 'failed' | 'partially-completed'>;
    }
>;

function getAgentRunCommandTerminalOutcome(outcome: AgentRunCommandTerminalOutcome) {
    return COMMAND_TERMINAL_OUTCOMES[outcome];
}

function settleAgentRunWorkLease(input: {
    runId: string;
    workId: string;
    leaseId: string;
    cancellationGeneration: number;
    idempotencyKey: string;
    receiptIdentity: string;
    terminalState: AgentRunWorkTerminalState;
    settledAt?: number;
}): SettleAgentRunWorkLeaseResult {
    const settledAt = input.settledAt ?? Date.now();
    let result: SettleAgentRunWorkLeaseResult = { status: 'missing-run' };
    const updated = updateAgentRunIfPresent(input.runId, settledAt, (run) => {
        const outcome = settleWorkLease({ ...input, run, settledAt });
        result = outcome.result;
        return outcome.run;
    });
    return updated === null ? { status: 'missing-run' as const } : result;
}

function settleAgentRunWorkLeaseAndTerminalize(input: {
    runId: string;
    workId: string;
    leaseId: string;
    cancellationGeneration: number;
    idempotencyKey: string;
    receiptIdentity: string;
    outcome: AgentRunCommandTerminalOutcome;
    settledAt?: number;
}): SettleAgentRunWorkLeaseResult {
    const settledAt = input.settledAt ?? Date.now();
    const current = readAgentRunState().runs.find((run) => run.runId === input.runId);
    if (!current) {
        return { status: 'missing-run' };
    }
    if (!current.batches.some((batch) => batch.batchId === input.workId)) {
        return { status: 'missing-batch' };
    }
    const terminal = getAgentRunCommandTerminalOutcome(input.outcome);
    let result: SettleAgentRunWorkLeaseResult = { status: 'missing-run' };
    const updated = updateAgentRunIfPresent(input.runId, settledAt, (run) => {
        const outcome = settleWorkLease({ ...input, terminalState: terminal.terminalState, run, settledAt });
        result = outcome.result;
        if (outcome.result.status !== 'settled') {
            return outcome.run;
        }
        const holdsForLaterBatch = input.outcome === 'no-op' && hasRemainingScheduledBatches(outcome.run);
        let phase = outcome.run.phase;
        if (!holdsForLaterBatch) {
            phase = reduceAgentRunTransition(outcome.run.phase, {
                type: 'phase-requested',
                phase: terminal.phase,
            });
        }
        return {
            ...outcome.run,
            batches: outcome.run.batches.map((batch) =>
                batch.batchId === input.workId ? { ...batch, status: terminal.batchStatus } : batch
            ),
            phase,
        };
    });
    return updated === null ? { status: 'missing-run' as const } : result;
}

export const runWorkLeaseFunctions = {
    requireAgentRunManualResume,
    claimAgentRunDecisionResume,
    releaseAgentRunDecisionResumeClaim,
    selectAgentRunDecisionAlternative,
    cancelAgentRun,
    acknowledgeAgentRunCancellation,
    recoverInterruptedAgentRunState,
    claimAgentRunWorkLease,
    retryAgentRunWorkLease,
    getAgentRunCommandTerminalOutcome,
    settleAgentRunWorkLease,
    settleAgentRunWorkLeaseAndTerminalize,
} as const;
