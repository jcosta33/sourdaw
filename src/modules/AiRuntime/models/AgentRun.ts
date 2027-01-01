import { type AgentContextEvidence } from './AgentContext';
import { type AgentExecutionMode } from './AgentExecutionMode';
import {
    type AgentRunArtifact,
    type AgentRunBatch,
    type AgentRunCancellation,
    type AgentRunCommittedWork,
    type AgentRunError,
    type AgentRunManualResume,
    type AgentRunModelRoute,
    type AgentRunPendingEffectContinuation,
    type AgentRunPendingEffectRecovery,
    type AgentRunPreparedStemImportRecovery,
    type AgentRunPreparedStemImportRecoveryCapsule,
    type AgentRunProviderUsage,
    type AgentRunReceipt,
    type AgentRunRetriableWork,
    type AgentRunSaga,
    type AgentRunTemporaryAsset,
    type AgentRunWorkLease,
} from './AgentRun/ExecutionAndRecovery';
import {
    type AgentRunBudgetAttempt,
    type AgentRunBudgets,
    type AgentRunDecision,
    type AgentRunDecisionResume,
    type AgentRunGrants,
    type AgentRunPlan,
    type AgentRunScope,
} from './AgentRun/PlanAndDecision';

export { MAX_AUDIBLE_CLAIM_METRICS, MAX_AUDIBLE_PREDICTIONS } from './AgentRun/AudibleImpact';
export type {
    AgentRunAudiblePrediction,
    AgentRunAudiblePredictionOutcome,
    AgentRunAudibleVerification,
    AgentRunMeasuredAudibleMetric,
    AgentRunMeasuredFigure,
    AgentRunObservedAudibleImpact,
    AgentRunPlanAudibleImpact,
} from './AgentRun/AudibleImpact';
export {
    AGENT_RUN_ERROR_CATEGORIES,
    AGENT_RUN_PREPARED_STEM_IMPORT_RECOVERY_SCHEMA_VERSION,
    AGENT_RUN_SAGA_SCHEMA_VERSION,
} from './AgentRun/ExecutionAndRecovery';
export type {
    AgentRunArtifact,
    AgentRunBatch,
    AgentRunCancellation,
    AgentRunCommandBatchAuthority,
    AgentRunCommittedWork,
    AgentRunError,
    AgentRunErrorCategory,
    AgentRunErrorCause,
    AgentRunErrorRelated,
    AgentRunErrorRemediation,
    AgentRunManualResume,
    AgentRunModelRoute,
    AgentRunPendingEffect,
    AgentRunPendingEffectContinuation,
    AgentRunPendingEffectRecovery,
    AgentRunPreparedStemImportRecovery,
    AgentRunPreparedStemImportRecoveryCapsule,
    AgentRunProviderUsage,
    AgentRunReceipt,
    AgentRunRetriableWork,
    AgentRunSaga,
    AgentRunSagaStep,
    AgentRunSagaStepState,
    AgentRunTemporaryAsset,
    AgentRunWorkLease,
    AgentRunWorkOwnerKind,
    AgentRunWorkTerminalState,
} from './AgentRun/ExecutionAndRecovery';
export { AGENT_PLAN_UNCERTAINTY, hasRemainingScheduledBatches } from './AgentRun/PlanAndDecision';
export type {
    AgentPlanProposal,
    AgentPlanUncertainty,
    AgentRunBatchSchedule,
    AgentRunBatchScheduleSlice,
    AgentRunBudgetAttempt,
    AgentRunBudgetEstimateMethod,
    AgentRunBudgets,
    AgentRunBulkSetBatchSchedule,
    AgentRunDecision,
    AgentRunDecisionResume,
    AgentRunGrants,
    AgentRunPlan,
    AgentRunPlanAlternative,
    AgentRunPlanApprovalPoint,
    AgentRunPlanCapability,
    AgentRunPlanExpectedImpact,
    AgentRunPlanStep,
    AgentRunProviderProposal,
    AgentRunScope,
    AgentRunVibeRunBatchSchedule,
    PlannedAgentRunBatchSchedule,
} from './AgentRun/PlanAndDecision';

export const AGENT_RUN_SCHEMA_VERSION = 1 as const;

export const AGENT_RUN_PHASES = [
    'created',
    'planning',
    'waiting-for-approval',
    'previewing',
    'executing',
    'paused',
    'completed',
    'failed',
    'cancelled',
    'partially-completed',
] as const;

export type AgentRunPhase = (typeof AGENT_RUN_PHASES)[number];

/** The longest text a persisted run keeps in any one field; longer text is refused when the run is read. */
export const AGENT_RUN_MAX_TEXT_LENGTH = 128 * 1024;

export type AgentRun = {
    schemaVersion: typeof AGENT_RUN_SCHEMA_VERSION;
    runId: string;
    request: string;
    mode: AgentExecutionMode;
    phase: AgentRunPhase;
    revisions: {
        created: string | null;
        planned: string | null;
        approved: string | null;
        committed: string | null;
    };
    scope: AgentRunScope;
    grants: AgentRunGrants;
    budgets: AgentRunBudgets;
    budgetAttempts: AgentRunBudgetAttempt[];
    plan: AgentRunPlan | null;
    decision: AgentRunDecision | null;
    resume: AgentRunDecisionResume | null;
    batches: AgentRunBatch[];
    receipts: AgentRunReceipt[];
    renders: AgentRunArtifact[];
    analyses: AgentRunArtifact[];
    modelRoute: AgentRunModelRoute;
    providerUsage: AgentRunProviderUsage[];
    errors: AgentRunError[];
    saga: AgentRunSaga;
    cancellation: AgentRunCancellation;
    committedWork: AgentRunCommittedWork[];
    retriableWork: AgentRunRetriableWork[];
    temporaryAssets: AgentRunTemporaryAsset[];
    pendingEffectContinuations: AgentRunPendingEffectContinuation[];
    preparedStemImports: AgentRunPreparedStemImportRecovery[];
    manualResume: AgentRunManualResume;
    workLeases: AgentRunWorkLease[];
    contextEvidence: AgentContextEvidence | null;
    createdAt: number;
    /** When the run entered its current active stretch, or `null` while it holds no active stretch. */
    activeSince: number | null;
    updatedAt: number;
};

/** Phases in which a run holds machine resources and its wall-clock limit runs. */
export const AGENT_RUN_ACTIVE_PHASES: ReadonlySet<AgentRunPhase> = new Set<AgentRunPhase>([
    'planning',
    'previewing',
    'executing',
]);

/** Phases from which a run proposes no further mutation, so nothing it holds can still be claimed. */
export const AGENT_RUN_TERMINAL_PHASES: ReadonlySet<AgentRunPhase> = new Set<AgentRunPhase>([
    'completed',
    'failed',
    'cancelled',
    'partially-completed',
]);

/**
 * Anchors `activeSince` at the moment the run entered the active stretch it is in. Moving between
 * active phases keeps the anchor already held; leaving the active set drops it, so the time a run
 * spends waiting for approval or paused never ages it out of its wall-clock limit.
 */
export function trackActiveSince(current: AgentRun, next: AgentRun, at: number): AgentRun {
    if (!AGENT_RUN_ACTIVE_PHASES.has(next.phase)) {
        return { ...next, activeSince: null };
    }
    const continuesActiveStretch = AGENT_RUN_ACTIVE_PHASES.has(current.phase) && current.activeSince !== null;
    return { ...next, activeSince: continuesActiveStretch ? current.activeSince : at };
}

export type AgentRunState = {
    schemaVersion: typeof AGENT_RUN_SCHEMA_VERSION;
    runs: AgentRun[];
    /** Capacity-admitted recovery capabilities are retained independently of evictable run history. */
    pendingEffectRecoveryLedger?: AgentRunPendingEffectRecovery[];
    /** Prepared media cleanup authority is retained independently of evictable run history. */
    preparedStemImportRecoveryLedger?: AgentRunPreparedStemImportRecoveryCapsule[];
};
