import { type AiBackendPreference, type RunnableAiBackend } from '../LlmOrchestrationTypes';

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
    | 'pending'
    | 'external-pending'
    | 'committed'
    | 'compensated'
    | 'uncompensated'
    | 'manual-repair'
    | 'reviewed';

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
