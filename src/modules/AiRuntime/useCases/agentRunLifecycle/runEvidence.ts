import { AGENT_RUN_TERMINAL_PHASES } from '../../models/AgentRun';
import { createLegacyAgentRunPlan } from '../../transformers/createLegacyAgentRunPlan';
import { reduceAgentRunTransition } from '../agentRequestOrchestration/reduceAgentRunTransition';
import { NO_AUDIBLE_CLAIM_REASON } from '../deriveMeasuredAudibleImpact';
import { derivePredictedAudibleImpact } from '../derivePredictedAudibleImpact';
import { metricGoalStateCodec } from '../metricGoalStateCodec';
import { readAgentRunAdmissionRefusal } from '../readAgentRunAdmissionRefusal';

import { runFoundationFunctions } from './runFoundation';

import type {
    AgentRun,
    AgentRunArtifact,
    AgentRunBatch,
    AgentRunBudgets,
    AgentRunDecision,
    AgentRunError,
    AgentRunGrants,
    AgentRunPlan,
    AgentRunProviderUsage,
    AgentRunScope,
} from '../../models/AgentRun';
import type { ApplicationToolReceipt } from '../../models/ApplicationOwnedTool';
import type { AgentRunPlanBoundRefusal } from '../../validators/readAgentRunPlanBoundRefusal';

const { getAgentRun, mergeAgentRunBudgets, refuseDeferredMediaGrants, updateAgentRun } = runFoundationFunctions;

/**
 * Whether the run a plan write would leave can be persisted and read back; `null` admits it. An
 * unknown run is admitted here so the write refuses it with its own reason.
 */
function readAgentRunPlanWriteRefusal(
    run: AgentRun | null,
    write: (run: AgentRun) => AgentRun
): AgentRunPlanBoundRefusal | null {
    if (run === null) {
        return null;
    }
    return readAgentRunAdmissionRefusal(write(run));
}

export type RecordAgentRunPlanInput = {
    metricGoalState?: string;
    runId: string;
    summary: string;
    commandIds: string[];
    serializedBatchIdentity: string | null;
    applicationToolReceipts?: ApplicationToolReceipt[];
    revision: string;
    scope: AgentRunScope;
    grants: AgentRunGrants;
    budgets: AgentRunBudgets;
    plan?: AgentRunPlan;
    /** The measured claim this write itself supplies; every other plan write claims nothing audible. */
    audibleClaim?: AgentRunPlan['expectedImpact']['audible'];
    recordedAt?: number;
};

function recordAgentRunPlan(input: RecordAgentRunPlanInput): AgentRun {
    return updateAgentRun(input.runId, input.recordedAt ?? Date.now(), (run) => withRecordedPlan(run, input));
}

function admitAgentRunPlan(input: RecordAgentRunPlanInput): AgentRunPlanBoundRefusal | null {
    return readAgentRunPlanWriteRefusal(getAgentRun(input.runId), (run) => withRecordedPlan(run, input));
}

function withRecordedPlan(run: AgentRun, input: RecordAgentRunPlanInput): AgentRun {
    if (AGENT_RUN_TERMINAL_PHASES.has(run.phase)) {
        throw new Error(`Terminal agent run cannot record a plan: ${run.runId}`);
    }
    return {
        ...run,
        phase: reduceAgentRunTransition(run.phase, { type: 'plan-recorded' }),
        revisions: { ...run.revisions, planned: input.revision },
        scope: structuredClone(input.scope),
        grants: structuredClone(refuseDeferredMediaGrants(input.grants)),
        budgets: mergeAgentRunBudgets(run.budgets, input.budgets),
        plan: withAudibleClaim(
            carryBatchSchedule(
                {
                    ...structuredClone(
                        input.plan ??
                            createLegacyAgentRunPlan({
                                summary: input.summary,
                                commandIds: input.commandIds,
                                serializedBatchIdentity: input.serializedBatchIdentity,
                                applicationToolReceipts: input.applicationToolReceipts ?? [],
                                revision: input.revision,
                                scope: input.scope,
                            })
                    ),
                    metricGoalState: input.metricGoalState ?? input.plan?.metricGoalState,
                },
                run.plan
            ),
            input.audibleClaim,
            input.metricGoalState ?? input.plan?.metricGoalState
        ),
    };
}

/**
 * A measured claim describes one measurement of one batch, so a plan keeps it only when the write
 * that records the plan supplies it. Every other write states what the frozen goal state predicts
 * with nothing verified, or claims nothing when the request states no perceptual or comparative goal.
 */
function withAudibleClaim(
    plan: AgentRunPlan,
    claim: AgentRunPlan['expectedImpact']['audible'] | undefined,
    suppliedMetricGoalState: string | undefined
): AgentRunPlan {
    // Only the state the write itself supplies is predicted from; a state carried over from an earlier batch is not.
    const audible = claim ??
        derivePredictedAudibleImpact({ state: metricGoalStateCodec(suppliedMetricGoalState) }) ?? {
            status: 'not-claimed',
            reason: NO_AUDIBLE_CLAIM_REASON,
        };
    return { ...plan, expectedImpact: { ...plan.expectedImpact, audible } };
}

/** Keep the run's approval snapshot aligned when a pending card is rebound after unrelated project edits. */
function rebindAgentRunMetricGoalState(input: {
    runId: string;
    expectedMetricGoalState: string | undefined;
    metricGoalState: string;
    revision: string;
}): boolean {
    const run = getAgentRun(input.runId);
    if (run === null || run.plan === null) {
        return true;
    }
    if (run.phase !== 'waiting-for-approval' || run.plan.metricGoalState !== input.expectedMetricGoalState) {
        return false;
    }
    updateAgentRun(input.runId, Date.now(), (current) => {
        let plan = null;
        if (current.plan !== null) {
            plan = withAudibleClaim(
                { ...current.plan, metricGoalState: input.metricGoalState, revision: input.revision },
                undefined,
                input.metricGoalState
            );
        }
        return {
            ...current,
            revisions: { ...current.revisions, planned: input.revision },
            plan,
        };
    });
    return true;
}

/** A plan recorded for a later batch replaces the earlier one but never drops the schedule both belong to. */
function carryBatchSchedule(next: AgentRunPlan, previous: AgentRunPlan | null): AgentRunPlan {
    if (next.metricGoalState === undefined && previous?.metricGoalState !== undefined) {
        next = { ...next, metricGoalState: previous.metricGoalState };
    }
    if (next.batchSchedule !== undefined || previous?.batchSchedule === undefined) {
        return next;
    }
    return { ...next, batchSchedule: structuredClone(previous.batchSchedule) };
}

function recordAgentRunDecision(input: { runId: string; decision: AgentRunDecision; recordedAt?: number }): AgentRun {
    return updateAgentRun(input.runId, input.recordedAt ?? Date.now(), (run) => ({
        ...run,
        decision: structuredClone(input.decision),
    }));
}

export type RecordAgentRunApplicationToolEvidenceInput = {
    runId: string;
    summary: string;
    applicationToolReceipts: ApplicationToolReceipt[];
    revision: string;
    scope: AgentRunScope;
    grants: AgentRunGrants;
    budgets: AgentRunBudgets;
    recordedAt?: number;
};

function recordAgentRunApplicationToolEvidence(input: RecordAgentRunApplicationToolEvidenceInput): AgentRun {
    return updateAgentRun(input.runId, input.recordedAt ?? Date.now(), (run) =>
        withApplicationToolEvidence(run, input)
    );
}

function admitAgentRunApplicationToolEvidence(
    input: RecordAgentRunApplicationToolEvidenceInput
): AgentRunPlanBoundRefusal | null {
    return readAgentRunPlanWriteRefusal(getAgentRun(input.runId), (run) => withApplicationToolEvidence(run, input));
}

function withApplicationToolEvidence(run: AgentRun, input: RecordAgentRunApplicationToolEvidenceInput): AgentRun {
    if (run.plan !== null) {
        const plan = withAudibleClaim(
            { ...run.plan, applicationToolReceipts: structuredClone(input.applicationToolReceipts) },
            undefined,
            run.plan.metricGoalState
        );
        return { ...run, plan };
    }
    const plan = createLegacyAgentRunPlan({
        summary: input.summary,
        commandIds: [],
        serializedBatchIdentity: null,
        applicationToolReceipts: input.applicationToolReceipts,
        revision: input.revision,
        scope: input.scope,
    });
    return {
        ...run,
        revisions: { ...run.revisions, planned: run.revisions.planned ?? input.revision },
        scope: structuredClone(input.scope),
        grants: structuredClone(refuseDeferredMediaGrants(input.grants)),
        budgets: mergeAgentRunBudgets(run.budgets, input.budgets),
        plan,
    };
}

function recordAgentRunBatch(input: { runId: string; batch: AgentRunBatch; recordedAt?: number }): AgentRun {
    return updateAgentRun(input.runId, input.recordedAt ?? Date.now(), (run) => ({
        ...run,
        batches: [
            ...run.batches.filter((batch) => batch.batchId !== input.batch.batchId),
            structuredClone(input.batch),
        ],
    }));
}

function replaceAgentRunBatchAtomically(input: {
    runId: string;
    replacedBatchId: string;
    expectedCommandIds: readonly string[];
    batch: AgentRunBatch;
    planUpdate?: RecordAgentRunPlanInput;
}): AgentRun {
    return updateAgentRun(
        input.runId,
        Date.now(),
        (run) => {
            const original = run.batches.find((batch) => batch.batchId === input.replacedBatchId);
            if (
                (input.batch.batchId !== input.replacedBatchId &&
                    run.batches.some((batch) => batch.batchId === input.batch.batchId)) ||
                !original ||
                original.status !== 'waiting-for-approval' ||
                JSON.stringify(original.commandIds) !== JSON.stringify(input.expectedCommandIds)
            ) {
                throw new Error('The original approval batch is no longer waiting');
            }
            const planned = input.planUpdate ? withRecordedPlan(run, input.planUpdate) : run;
            return {
                ...planned,
                phase: reduceAgentRunTransition(planned.phase, {
                    type: 'phase-requested',
                    phase: 'waiting-for-approval',
                }),
                batches: [
                    ...planned.batches
                        .filter((batch) => batch.batchId !== input.batch.batchId)
                        .map((batch) =>
                            batch.batchId === input.replacedBatchId ? { ...batch, status: 'cancelled' as const } : batch
                        ),
                    structuredClone(input.batch),
                ],
            };
        },
        true
    );
}

function updateAgentRunBatchStatus(input: {
    runId: string;
    batchId: string;
    status: AgentRunBatch['status'];
    receiptIdentity?: string;
    recordedAt?: number;
}): AgentRun {
    return updateAgentRun(input.runId, input.recordedAt ?? Date.now(), (run) => ({
        ...run,
        batches: run.batches.map((batch) => {
            if (batch.batchId !== input.batchId) {
                return batch;
            }
            return {
                ...batch,
                status: input.status,
                receiptIdentity: input.receiptIdentity ?? batch.receiptIdentity,
            };
        }),
    }));
}

function recordAgentRunProviderUsage(input: {
    runId: string;
    usage: AgentRunProviderUsage;
    recordedAt?: number;
}): AgentRun {
    return updateAgentRun(input.runId, input.recordedAt ?? Date.now(), (run) => {
        const usage = structuredClone(input.usage);
        let existingIndex = -1;
        if (usage.correlationId !== undefined) {
            existingIndex = run.providerUsage.findIndex((candidate) => candidate.correlationId === usage.correlationId);
        }
        if (existingIndex >= 0) {
            const existing = run.providerUsage[existingIndex];
            if (existing === undefined) {
                throw new Error('Agent run provider usage entry disappeared.');
            }
            const providerUsage = [...run.providerUsage];
            providerUsage[existingIndex] = {
                ...existing,
                ...usage,
                attempt: existing.attempt,
                disclosure: existing.disclosure ?? usage.disclosure,
            };
            return { ...run, providerUsage };
        }
        usage.attempt ??= run.providerUsage.length + 1;
        return {
            ...run,
            modelRoute:
                usage.routeId !== undefined ? { ...run.modelRoute, selectedRouteId: usage.routeId } : run.modelRoute,
            providerUsage: [...run.providerUsage, usage],
        };
    });
}

/**
 * One artifact identity holds one entry. A render reports progress through several receipts, so a
 * later report of the same `artifactId` supersedes the earlier one in place rather than adding a
 * second entry that would count one artifact twice and leave its stale status readable.
 */
function recordAgentRunArtifact(input: {
    runId: string;
    kind: 'render' | 'analysis';
    artifact: AgentRunArtifact;
    recordedAt?: number;
}): AgentRun {
    return updateAgentRun(input.runId, input.recordedAt ?? Date.now(), (run) => {
        const key = input.kind === 'render' ? 'renders' : 'analyses';
        const current = run[key];
        const artifact = structuredClone(input.artifact);
        const existingIndex = current.findIndex((candidate) => candidate.artifactId === artifact.artifactId);
        if (existingIndex < 0) {
            return { ...run, [key]: [...current, artifact] };
        }
        const artifacts = [...current];
        artifacts[existingIndex] = artifact;
        return { ...run, [key]: artifacts };
    });
}

function recordAgentRunError(input: {
    runId: string;
    error: AgentRunError;
    terminal?: boolean;
    recordedAt?: number;
}): AgentRun {
    return updateAgentRun(input.runId, input.recordedAt ?? input.error.occurredAt, (run) => {
        const phase = reduceAgentRunTransition(run.phase, {
            type: 'error-recorded',
            terminal: input.terminal ?? false,
            hasCommittedWork: run.committedWork.length > 0,
        });
        const errorWorkId = input.error.workId;
        let batches = run.batches;
        if (errorWorkId) {
            batches = run.batches.map((batch) =>
                batch.batchId === errorWorkId ? { ...batch, status: 'failed' } : batch
            );
        }
        let retriableWork = run.retriableWork;
        if (!input.error.retriable && errorWorkId) {
            retriableWork = run.retriableWork.filter((work) => work.workId !== errorWorkId);
        }
        return {
            ...run,
            phase,
            batches,
            errors: [...run.errors, structuredClone(input.error)],
            retriableWork,
        };
    });
}

export const runEvidenceFunctions = {
    readAgentRunPlanWriteRefusal,
    recordAgentRunPlan,
    admitAgentRunPlan,
    withRecordedPlan,
    withAudibleClaim,
    rebindAgentRunMetricGoalState,
    carryBatchSchedule,
    recordAgentRunDecision,
    recordAgentRunApplicationToolEvidence,
    admitAgentRunApplicationToolEvidence,
    withApplicationToolEvidence,
    recordAgentRunBatch,
    replaceAgentRunBatchAtomically,
    updateAgentRunBatchStatus,
    recordAgentRunProviderUsage,
    recordAgentRunArtifact,
    recordAgentRunError,
} as const;
