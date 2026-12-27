import { type AgentContextEvidence } from './AgentContext';
import { type AgentExecutionMode, type AgentTrustCeiling } from './AgentExecutionMode';
import { type ApplicationToolReceipt } from './ApplicationOwnedTool';
import { type AiBackendPreference, type RunnableAiBackend } from './LlmOrchestrationTypes';
import { MAX_METRIC_GOAL_STATE_BYTES, type MetricGoal, type MetricGoalEvaluation } from './MetricGoalAdmission';
import { type ProviderRequestTokenCeilingMethod } from './ModelProviderBudgetEstimate';
import { type PerceptualConstraintReading } from './PerceptualConstraint';
import { type BoundRequestProtections } from './ProposalGroundingBasis';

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

export type AgentRunScope = {
    targetIds: string[];
    targetRanges: Array<{ startBeat: number; endBeat: number }>;
    protectedTargetIds: string[];
    protectedRanges: Array<{ startBeat: number; endBeat: number }>;
};

export type AgentRunGrants = {
    allowedOperationPrefixes: string[];
    create: boolean;
    delete: boolean;
    routing: boolean;
    tempo: boolean;
    master: boolean;
    file: boolean;
    audioUpload: boolean;
    remoteGeneration: boolean;
    autoCommit: boolean;
};

export type AgentRunBudgets = {
    limits: Record<string, number>;
    consumed: Record<string, number>;
};

export type AgentRunBudgetEstimateMethod = ProviderRequestTokenCeilingMethod;

export type AgentRunBudgetAttempt = {
    attemptId: string;
    category: string;
    reserved: number;
    actual: number;
    provenance: 'provider-reported' | 'versioned-estimate' | 'unavailable';
    estimateMethod?: AgentRunBudgetEstimateMethod;
    final: boolean;
};

export type AgentRunPlan = {
    metricGoalState?: string;
    summary: string;
    commandIds: string[];
    serializedBatchIdentity: string | null;
    applicationToolReceipts?: ApplicationToolReceipt[];
    terminalMeasurementSettlement?: string;
    revision: string | null;
    classification: 'simple' | 'complex';
    showPlanPanel: boolean;
    objective: string;
    interpretedConstraints: string[];
    scope: AgentRunScope;
    steps: AgentRunPlanStep[];
    expectedImpact: AgentRunPlanExpectedImpact;
    capabilities: AgentRunPlanCapability[];
    risks: string[];
    approvalPoints: AgentRunPlanApprovalPoint[];
    validationStrategy: string[];
    stoppingConditions: string[];
    alternatives: AgentRunPlanAlternative[];
    needsUserDecision: boolean;
    /** Present only when the request expanded past one batch and runs as successive approved batches. */
    batchSchedule?: AgentRunBatchSchedule;
};

/** One batch of a schedule: its compiled slice, kept serialized until the run proposes it. */
export type AgentRunBatchScheduleSlice = {
    position: number;
    commandCount: number;
    targetIds: string[];
    serializedSlice: string;
};

/**
 * The successive batches one request expanded to, each proposed, approved, undone and receipted on
 * its own. `position` is the 1-based batch the run most recently proposed; the run is not complete
 * while a later position remains.
 */
type AgentRunBatchScheduleBase = {
    /** Original semantic obligations persist across every slice; proof is rebound per batch. */
    metricGoalState?: string;
    schemaVersion: 1;
    scheduleId: string;
    position: number;
    total: number;
    totalCommands: number;
    interactionMode: Extract<AgentExecutionMode, 'apply' | 'macro'>;
    trustCeiling: AgentTrustCeiling | null;
    /** The provider proposal every batch is planned under, serialized; `null` when there was none. */
    serializedProviderProposal: string | null;
    /** The request's protection owners as resolved when its first batch was admitted. */
    requestProtections?: BoundRequestProtections;
    slices: AgentRunBatchScheduleSlice[];
};

/**
 * What each slice holds decides how a later slice is read back and grounded. A `bulk-set` slice is the
 * serialized evidence of one cut of a compiled set list; a schedule stored before kinds existed reads
 * as `bulk-set`, the only kind there was.
 */
export type AgentRunBulkSetBatchSchedule = AgentRunBatchScheduleBase & { kind: 'bulk-set' };

/**
 * A whole-project vibe run: position 1 is the production brief, and each later position is one batch
 * of the application's plan, named by its batch id in `serializedSlice`. The plan was read against the
 * brief at `briefRevision`, and a later batch is grounded only while the live brief is still that
 * revision. `recordedConstraints` are the request's perceptual constraints as they were read when the
 * brief was admitted, which every batch is held to instead of a reading of the request against the
 * project as it is when the batch is proposed.
 */
export type AgentRunVibeRunBatchSchedule = AgentRunBatchScheduleBase & {
    kind: 'vibe-run';
    serializedPlan: string;
    briefRevision: number;
    recordedConstraints: PerceptualConstraintReading;
};

export type AgentRunBatchSchedule = AgentRunBulkSetBatchSchedule | AgentRunVibeRunBatchSchedule;

/** A schedule as the planner produces it, before the run binds its interaction mode and trust ceiling. */
export type PlannedAgentRunBatchSchedule =
    | Omit<AgentRunBulkSetBatchSchedule, 'interactionMode' | 'trustCeiling'>
    | Omit<AgentRunVibeRunBatchSchedule, 'interactionMode' | 'trustCeiling'>;

/** Whether a later batch of this run's schedule is still owed, so a committed batch does not complete it. */
export function hasRemainingScheduledBatches(run: { plan: AgentRunPlan | null }): boolean {
    const schedule = run.plan?.batchSchedule;
    return schedule !== undefined && schedule.position < schedule.total;
}

export type AgentRunPlanStep = {
    order: number;
    actionType: string;
    description: string;
};

/** A scalar figure exactly as the measurement reported it, with the unit its metric definition fixes. */
export type AgentRunMeasuredFigure = { value: number; unit: string };

/** One metric a measured preview moved: its figures before and after the batch and the compared change. */
export type AgentRunMeasuredAudibleMetric = {
    targetId: string;
    targetKind: 'master' | 'track' | 'bus';
    /** The beat range the figures were measured over. */
    range: { startBeat: number; endBeat: number; sectionId: string | null };
    metricId: string;
    baseline: AgentRunMeasuredFigure;
    preview: AgentRunMeasuredFigure;
    delta: AgentRunMeasuredFigure;
};

/** The longest text a persisted run keeps in any one field; longer text is refused when the run is read. */
export const AGENT_RUN_MAX_TEXT_LENGTH = 128 * 1024;

/** The most figures a plan's audible claim lists; the persisted run is refused past it, so a claim never exceeds it. */
export const MAX_AUDIBLE_CLAIM_METRICS = 256;

/**
 * The most predictions a plan's audible claim lists. A goal state is at most
 * `MAX_METRIC_GOAL_STATE_BYTES` and the smallest goal serializes to 188 bytes, so no state holds more
 * goals than this and a claim derived from a stored state never exceeds the reader's ceiling.
 */
export const MAX_AUDIBLE_PREDICTIONS = Math.floor(MAX_METRIC_GOAL_STATE_BYTES / 188);

/** What a measured verification found for one prediction: the evaluation's own figures for that goal. */
export type AgentRunAudiblePredictionOutcome = Pick<
    MetricGoalEvaluation['criteria'][number],
    'baseline' | 'observed' | 'reference' | 'unit' | 'status'
>;

/**
 * One frozen metric goal as the plan predicts it before any preview is measured: the goal's own fields,
 * and `outcome` once a measurement bound to the same batch has been evaluated against it.
 */
export type AgentRunAudiblePrediction = Pick<
    MetricGoal<string>,
    | 'goalId'
    | 'stepId'
    | 'metricId'
    | 'band'
    | 'targetIds'
    | 'referenceTargetIds'
    | 'range'
    | 'relation'
    | 'targetValue'
    | 'tolerance'
    | 'source'
> & { outcome: AgentRunAudiblePredictionOutcome | null };

/** The admission's verdict on the predictions against the bound measurement. */
export type AgentRunAudibleVerification = {
    status: 'verified' | 'blocked';
    failure: MetricGoalEvaluation['failure'];
    reason: string | null;
};

/** The metrics a bound measurement moved, never a prediction; omitted when more moved than a plan can list. */
export type AgentRunObservedAudibleImpact =
    { status: 'listed'; metrics: AgentRunMeasuredAudibleMetric[] } | { status: 'omitted'; reason: string };

/**
 * What the plan says the batch does to the sound: nothing, the figures of a measurement bound to
 * exactly this batch at this revision, or the frozen metric goals of a perceptual or comparative
 * request stated as predictions before measurement and shown beside what was measured after it.
 */
export type AgentRunPlanAudibleImpact =
    | { status: 'not-claimed'; reason: string }
    | { status: 'measured'; revision: string; batchContentHash: string; metrics: AgentRunMeasuredAudibleMetric[] }
    | {
          status: 'predicted';
          kind: 'perceptual' | 'comparative';
          revision: string;
          batchContentHash: string;
          predictions: AgentRunAudiblePrediction[];
          /** Null until a measurement bound to this batch exists. */
          verification: AgentRunAudibleVerification | null;
          observed: AgentRunObservedAudibleImpact;
      };

export type AgentRunPlanExpectedImpact = {
    project: string[];
    audible: AgentRunPlanAudibleImpact;
};

export type AgentRunPlanCapability = {
    id: string;
    source: 'action-catalog' | 'application-tool-catalog' | 'budget' | 'asset' | 'data-policy';
    prerequisite: string;
    status: 'available' | 'required' | 'unavailable';
};

export type AgentRunPlanApprovalPoint = {
    kind: 'command-confirmation' | 'user-decision';
    reason: string;
};

export type AgentRunPlanAlternative = {
    id: string;
    label: string;
    changesAuthority: boolean;
};

export const AGENT_PLAN_UNCERTAINTY = [
    'ambiguous-target',
    'exploratory-outcome',
    'conflicted-constraints',
    'capability-mismatch',
] as const;

/** `unspecified` stands for wording outside the advertised values; it is never advertised itself. */
export type AgentPlanUncertainty = (typeof AGENT_PLAN_UNCERTAINTY)[number] | 'unspecified';

/**
 * Provider-authored intent evidence. It is inert until application-owned scope,
 * grants, budgets, and assets admit the corresponding command batch.
 */
export type AgentPlanProposal = {
    semantic: { classification: 'simple' | 'complex'; uncertainty: AgentPlanUncertainty[] };
    objective: string;
    constraints: string[];
    scope: AgentRunScope;
    capabilityIds: string[];
    assetIds: string[];
    alternatives: AgentRunPlanAlternative[];
    validationStrategy: string[];
    stoppingConditions: string[];
};

/** @deprecated Keep the persisted name stable while the proposal contract is shared by all providers. */
export type AgentRunProviderProposal = AgentPlanProposal;

export type AgentRunDecision = {
    decisionId: string;
    capabilitySchemaIdentity: string;
    proposalIdentity: string;
    budgets: AgentRunBudgets;
    revision: string;
    scope: AgentRunScope;
    grants: AgentRunGrants;
    alternatives: AgentRunPlanAlternative[];
    reason: string;
    selectedAlternativeId: string | null;
    resumeAttemptId: string | null;
};

/** Typed handoff evidence for a replacement planning attempt after a user decision. */
export type AgentRunDecisionResume = {
    sourceRunId: string;
    decisionId: string;
    selectedAlternativeId: string;
    selectedAlternative: AgentRunPlanAlternative;
    proposalIdentity: string;
    capabilitySchemaIdentity: string;
    revision: string;
    scope: AgentRunScope;
    grants: AgentRunGrants;
    budgets: AgentRunBudgets;
};

export type AgentRunBatch = {
    batchId: string;
    commandIds: string[];
    /** `skipped`: a vibe-run batch the user passed over at its card; it executed nothing and the run went on. */
    status:
        | 'planned'
        | 'waiting-for-approval'
        | 'previewed'
        | 'executing'
        | 'committed'
        | 'no-op'
        | 'skipped'
        | 'failed'
        | 'cancelled';
    receiptIdentity: string | null;
};

export type AgentRunReceipt = {
    workId: string;
    receiptIdentity: string;
    revertGroupId: string | null;
    committedAt: number;
};

export type AgentRunArtifact = {
    artifactId: string;
    workId: string;
    status: 'pending' | 'completed' | 'failed';
    summary: string | null;
};

export type AgentRunProviderUsage = {
    attempt?: number;
    provider: string;
    model: string | null;
    inputTokens: number | null;
    outputTokens: number | null;
    cachedInputTokens?: number | null;
    provenance: 'provider-reported' | 'versioned-estimate' | 'unavailable';
    correlationId?: string;
    status?: 'complete' | 'partial' | 'failed' | 'cancelled' | 'unavailable';
    retryable?: boolean | null;
    partialOutputDisposition?: 'none' | 'preserve' | 'discard';
    routeId?: string;
    /** Historical execution evidence only; it is never an inference route. */
    executor?: RunnableAiBackend | 'legacy-unknown';
    fallbackReason?: string | null;
    disclosure?: {
        requestId: string;
        categories: string[];
        retention: {
            applicationState: 'unknown';
            abuseMonitoring: 'unknown';
            promptCache: 'unknown';
            safetyLegalException: 'unknown';
            unknown: 'unknown';
        };
    };
    /** Whether the hosted tool-planning request behind this attempt sent a strict tool schema. */
    strictToolSchemas?: boolean;
    /** Anthropic-only cache-write usage figure; other providers report no figure for this. */
    cacheWriteInputTokens?: number | null;
};

export type AgentRunModelRoute = {
    requestedRoute: AiBackendPreference | 'legacy-unknown';
    selectedRouteId: string | null;
};

export type AgentRunError = {
    code: string;
    message: string;
    occurredAt: number;
    retriable: boolean;
    workId: string | null;
    /** Application-owned classification. Never contains provider output or secrets. */
    category?: AgentRunErrorCategory;
    related?: AgentRunErrorRelated;
    remediation?: AgentRunErrorRemediation;
    cause?: AgentRunErrorCause;
};

export const AGENT_RUN_ERROR_CATEGORIES = [
    'schema',
    'authorization',
    'resolution',
    'conflict',
    'project',
    'device',
    'plugin',
    'asset',
    'render',
    'analysis',
    'provider',
    'network',
    'budget',
    'cancellation',
    'internal',
] as const;
export type AgentRunErrorCategory = (typeof AGENT_RUN_ERROR_CATEGORIES)[number];
export type AgentRunErrorRelated = {
    targetIds: string[];
    commandIds: string[];
    workIds: string[];
    receiptIdentities: string[];
    artifactIds: string[];
};
export type AgentRunErrorRemediation = {
    retry: 'never' | 'read-only' | 'owner-proven-idempotent';
    userAction: 'none' | 'review-scope' | 'resolve-conflict' | 'retry-later' | 'manual-repair' | 'reconfigure';
    compensation: 'not-needed' | 'available' | 'attempted' | 'completed' | 'uncompensated' | 'manual-repair';
};
export type AgentRunErrorCause = { kind: 'known-domain' | 'unknown-internal'; source: string };

export const AGENT_RUN_SAGA_SCHEMA_VERSION = 1 as const;
export type AgentRunSagaStepState =
    'pending' | 'external-pending' | 'committed' | 'compensated' | 'uncompensated' | 'manual-repair' | 'reviewed';
export type AgentRunSagaStep = {
    stepId: string;
    order: number;
    owner: 'provider' | 'command' | 'render' | 'analysis' | 'import' | 'external-effect';
    workId: string;
    receiptIdentity: string | null;
    state: AgentRunSagaStepState;
    compensation: { available: boolean; attempts: number; lastError: string | null };
    relatedArtifactIds: string[];
    /** A terminal manual review is not evidence that the external effect completed. */
    manualReviewDisposition?: 'accepted' | 'discarded' | 'missing-evidence';
    updatedAt: number;
};
export type AgentRunSaga = { schemaVersion: typeof AGENT_RUN_SAGA_SCHEMA_VERSION; steps: AgentRunSagaStep[] };

export type AgentRunCancellation = {
    generation: number;
    requestedAt: number | null;
    reason: string | null;
    consumerAcknowledgedAt: number | null;
    transportAcknowledgedAt: number | null;
    backendAcknowledgedAt: number | null;
};

export type AgentRunCommittedWork = {
    workId: string;
    receiptIdentity: string;
    revertGroupId: string | null;
    committedAt: number;
};

export type AgentRunRetriableWork = {
    workId: string;
    idempotencyKey: string;
    receiptIdentity: string;
    idempotent: boolean;
    retriable: boolean;
};

export type AgentRunTemporaryAsset = {
    assetId: string;
    kind: 'render' | 'analysis' | 'import' | 'other';
    cleanupOwner: string;
    status: 'live' | 'cleanup-pending' | 'released';
    createdAt: number;
};

export const AGENT_RUN_PREPARED_STEM_IMPORT_RECOVERY_SCHEMA_VERSION = 1 as const;

export type AgentRunPreparedStemImportRecovery = {
    schemaVersion: typeof AGENT_RUN_PREPARED_STEM_IMPORT_RECOVERY_SCHEMA_VERSION;
    batchId: string;
    serializedCommandBatch: string;
    resources: Array<{
        audioBufferId: string;
        assetLeaseId: string | null;
    }>;
};

export type AgentRunPreparedStemImportRecoveryCapsule = AgentRunPreparedStemImportRecovery & {
    runId: string;
    status: 'pending' | 'manual-repair';
    lastError: string | null;
    manualRepairRequiredAt: number | null;
};

export type AgentRunManualResume = {
    required: boolean;
    reason: string | null;
    workIds: string[];
    requiredAt: number | null;
};

export type AgentRunCommandBatchAuthority = {
    projectId: string;
    baseRevision: string;
    scope: {
        targetIds: readonly string[];
        targetRanges: ReadonlyArray<{ startBeat: number; endBeat: number }>;
        protectedTargetIds: readonly string[];
        protectedRanges: ReadonlyArray<{ startBeat: number; endBeat: number }>;
    };
    grants: {
        allowedOperationPrefixes: readonly string[];
        create: boolean;
        delete: boolean;
        routing: boolean;
        tempo: boolean;
        master: boolean;
        file: boolean;
        audioUpload: boolean;
        remoteGeneration: boolean;
        autoCommit: boolean;
    };
    budgets: {
        maxCommands: number;
        maxCreatedTracks: number;
        maxDeletedObjects: number;
        maxAffectedTracks: number;
        maxAffectedClips: number;
        maxAutomationPoints: number;
        maxImportedAssets: number;
        maxRenderJobs: number;
    };
};

export type AgentRunPendingEffect = {
    commandId: string;
    operation: string;
    reason: string;
    state: 'pending';
} & (
    | { kind: 'runtime-graph'; remediation: 'retry' | 'repair' }
    | {
          kind: 'external-effect';
          remediation: 'reconcile' | 'manual-repair';
          failureKind?: 'retention-capacity';
      }
);

export type AgentRunPendingEffectContinuation = {
    batchId: string;
    effects: AgentRunPendingEffect[];
    receiptIdentity: string;
    recovery: 'reconcile-batch' | 'manual-repair';
    serializedBatch: string;
    authority: AgentRunCommandBatchAuthority;
    lastError: string | null;
    /** Exact post-commit revision for retained render evidence; absent only on legacy capsules. */
    sourceRevision?: string;
};

export type AgentRunPendingEffectRecovery = AgentRunPendingEffectContinuation & {
    runId: string;
    checkpoint: 'prepared' | 'durable';
};

export type AgentRunWorkOwnerKind = 'provider' | 'command' | 'render' | 'analysis' | 'cleanup';

export type AgentRunWorkTerminalState = 'completed' | 'failed' | 'cancelled' | 'orphaned';

export type AgentRunWorkLease = {
    leaseId: string;
    runId: string;
    workId: string;
    attempt: number;
    ownerKind: AgentRunWorkOwnerKind;
    cancellationGeneration: number;
    idempotencyKey: string;
    receiptIdentity: string;
    cleanupOwner: string;
    idempotent: boolean;
    retriable: boolean;
    claimedAt: number;
    terminalState: AgentRunWorkTerminalState | null;
    settledAt: number | null;
};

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
