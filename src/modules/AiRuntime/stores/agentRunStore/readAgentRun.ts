import { AGENT_CONTEXT_SCHEMA_VERSION } from '../../models/AgentContext';
import { AGENT_EXECUTION_MODES } from '../../models/AgentExecutionMode';
import { AGENT_RUN_ACTIVE_PHASES, AGENT_RUN_PHASES, AGENT_RUN_SCHEMA_VERSION } from '../../models/AgentRun';

import { readAgentContextEvidence } from './readAgentRunContext';
import { readAgentRunDecision, readAgentRunPlan } from './readAgentRunPlan';
import { readArtifact, readBatch, readError, readPendingEffectContinuation, readReceipt } from './readAgentRunRecords';
import {
    readCommittedWork,
    readPreparedStemImportRecoveries,
    readRetriableWork,
    readSaga,
    readTemporaryAsset,
    readWorkLease,
} from './readAgentRunSaga';
import {
    isRecord,
    readBlankableText,
    readCollection,
    readNonNegativeInteger,
    readNullableString,
    readNullableTimestamp,
    readNumberRecord,
    readRanges,
    readString,
    readStringArray,
    readTimestamp,
} from './readPrimitives';
import { readProviderUsage } from './readProviderUsage';

import type { AgentRun, AgentRunBudgetAttempt } from '../../models/AgentRun';
import type { UnknownRecord } from './readPrimitives';

function readFiniteNumber(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return null;
    }
    return value;
}

function readBudgetAttempt(value: unknown): AgentRunBudgetAttempt | null {
    if (!isRecord(value)) {
        return null;
    }
    const attemptId = readString(value.attemptId);
    const category = readString(value.category);
    const reserved = readFiniteNumber(value.reserved);
    const actual = readFiniteNumber(value.actual);
    const provenance = (['provider-reported', 'versioned-estimate', 'unavailable'] as const).find(
        (candidate) => candidate === value.provenance
    );
    let estimateMethod: AgentRunBudgetAttempt['estimateMethod'] | null = undefined;
    if (value.estimateMethod !== undefined) {
        estimateMethod =
            value.estimateMethod === 'compiled-provider-request-utf8-byte-token-ceiling-v1'
                ? 'compiled-provider-request-utf8-byte-token-ceiling-v1'
                : null;
    }
    if (attemptId === null) {
        return null;
    }
    if (category === null) {
        return null;
    }
    if (reserved === null) {
        return null;
    }
    if (actual === null) {
        return null;
    }
    if (provenance === undefined) {
        return null;
    }
    if (estimateMethod === null) {
        return null;
    }
    if (typeof value.final !== 'boolean') {
        return null;
    }
    const estimateMethodFields: Pick<AgentRunBudgetAttempt, 'estimateMethod'> = {};
    if (estimateMethod !== undefined) {
        estimateMethodFields.estimateMethod = estimateMethod;
    }
    const attempt: AgentRunBudgetAttempt = {
        attemptId,
        category,
        reserved,
        actual,
        provenance,
        ...estimateMethodFields,
        final: value.final,
    };
    return attempt;
}

function readBudgetAttempts(value: unknown): AgentRunBudgetAttempt[] | null {
    if (value === undefined) {
        return [];
    }
    return readCollection(value, readBudgetAttempt);
}

type AgentRunResumeFields = {
    sourceRunId: string | null;
    decisionId: string | null;
    selectedAlternativeId: string | null;
    proposalIdentity: string | null;
    capabilitySchemaIdentity: string | null;
    revision: string | null;
    selectedAlternative: unknown;
    scope: unknown;
    grants: unknown;
    budgets: unknown;
};

type AgentRunResumeValidFields = {
    sourceRunId: string;
    decisionId: string;
    selectedAlternativeId: string;
    proposalIdentity: string;
    capabilitySchemaIdentity: string;
    revision: string;
    selectedAlternative: UnknownRecord;
    scope: UnknownRecord;
    grants: UnknownRecord;
    budgets: UnknownRecord;
};

function areAgentRunResumeFieldsValid(
    fields: AgentRunResumeFields
): fields is AgentRunResumeFields & AgentRunResumeValidFields {
    const invalid = [
        fields.sourceRunId === null,
        fields.decisionId === null,
        fields.selectedAlternativeId === null,
        fields.proposalIdentity === null,
        fields.capabilitySchemaIdentity === null,
        fields.revision === null,
        !isRecord(fields.selectedAlternative),
        !isRecord(fields.scope),
        !isRecord(fields.grants),
        !isRecord(fields.budgets),
    ];
    return !invalid.some(Boolean);
}

function readAgentRunResume(value: unknown): AgentRun['resume'] {
    if (value === undefined || value === null) {
        return null;
    }
    if (!isRecord(value)) {
        return null;
    }
    const fields: AgentRunResumeFields = {
        sourceRunId: readString(value.sourceRunId),
        decisionId: readString(value.decisionId),
        selectedAlternativeId: readString(value.selectedAlternativeId),
        proposalIdentity: readString(value.proposalIdentity),
        capabilitySchemaIdentity: readString(value.capabilitySchemaIdentity),
        revision: readString(value.revision),
        selectedAlternative: value.selectedAlternative,
        scope: value.scope,
        grants: value.grants,
        budgets: value.budgets,
    };
    if (!areAgentRunResumeFieldsValid(fields)) {
        return null;
    }
    const parsedDecision = readAgentRunDecision({
        decisionId: fields.decisionId,
        capabilitySchemaIdentity: fields.capabilitySchemaIdentity,
        proposalIdentity: fields.proposalIdentity,
        budgets: fields.budgets,
        revision: fields.revision,
        scope: fields.scope,
        grants: fields.grants,
        alternatives: [fields.selectedAlternative],
        reason: 'resume',
        selectedAlternativeId: fields.selectedAlternativeId,
        resumeAttemptId: null,
    });
    if (parsedDecision === null || parsedDecision === undefined) {
        return null;
    }
    const alternative = parsedDecision.alternatives[0];
    if (alternative === undefined) {
        return null;
    }
    if (alternative.id !== fields.selectedAlternativeId) {
        return null;
    }
    return {
        sourceRunId: fields.sourceRunId,
        decisionId: fields.decisionId,
        selectedAlternativeId: fields.selectedAlternativeId,
        selectedAlternative: alternative,
        proposalIdentity: fields.proposalIdentity,
        capabilitySchemaIdentity: fields.capabilitySchemaIdentity,
        revision: fields.revision,
        scope: parsedDecision.scope,
        grants: parsedDecision.grants,
        budgets: parsedDecision.budgets,
    };
}

function readAgentRunModelRoute(value: unknown): AgentRun['modelRoute'] | null {
    if (value === undefined) {
        return { requestedRoute: 'legacy-unknown', selectedRouteId: null };
    }
    if (!isRecord(value)) {
        return null;
    }
    const requestedRoutes = ['auto', 'webllm', 'cloud', 'legacy-unknown'] as const;
    let requestedRoute: (typeof requestedRoutes)[number] | 'legacy-unknown' | undefined;
    if (value.requestedRoute === 'native') {
        requestedRoute = 'legacy-unknown';
    } else {
        requestedRoute = requestedRoutes.find((candidate) => candidate === value.requestedRoute);
    }
    const selectedRouteId = readNullableString(value.selectedRouteId);
    if (requestedRoute === undefined) {
        return null;
    }
    if (selectedRouteId === undefined) {
        return null;
    }
    return { requestedRoute, selectedRouteId };
}

type AgentRunRecordShapes = {
    revisions: UnknownRecord;
    scope: UnknownRecord;
    grants: UnknownRecord;
    budgets: UnknownRecord;
    cancellation: UnknownRecord;
    manualResume: UnknownRecord;
};

function hasAgentRunRecordShapes(value: UnknownRecord): value is UnknownRecord & AgentRunRecordShapes {
    return (
        isRecord(value.revisions) &&
        isRecord(value.scope) &&
        isRecord(value.grants) &&
        isRecord(value.budgets) &&
        isRecord(value.cancellation) &&
        isRecord(value.manualResume)
    );
}

type AgentRunFields = {
    runId: string | null;
    request: string | null;
    createdAt: number | null;
    updatedAt: number | null;
    mode: AgentRun['mode'] | undefined;
    phase: AgentRun['phase'] | undefined;
    storedActiveSince: number | null | undefined;
    createdRevision: string | null | undefined;
    plannedRevision: string | null | undefined;
    approvedRevision: string | null | undefined;
    committedRevision: string | null | undefined;
    targetIds: string[] | null;
    targetRanges: Array<{ startBeat: number; endBeat: number }> | null;
    protectedTargetIds: string[] | null;
    protectedRanges: Array<{ startBeat: number; endBeat: number }> | null;
    allowedOperationPrefixes: string[] | null;
    limits: Record<string, number> | null;
    consumed: Record<string, number> | null;
    budgetAttempts: AgentRun['budgetAttempts'] | null;
    plan: AgentRun['plan'] | undefined;
    decision: AgentRun['decision'] | undefined;
    resume: AgentRun['resume'];
    batches: AgentRun['batches'] | null;
    receipts: AgentRun['receipts'] | null;
    renders: AgentRun['renders'] | null;
    analyses: AgentRun['analyses'] | null;
    modelRoute: AgentRun['modelRoute'] | null;
    providerUsage: AgentRun['providerUsage'] | null;
    errors: AgentRun['errors'] | null;
    saga: AgentRun['saga'] | null;
    committedWork: AgentRun['committedWork'] | null;
    retriableWork: AgentRun['retriableWork'] | null;
    temporaryAssets: AgentRun['temporaryAssets'] | null;
    pendingEffectContinuations: AgentRun['pendingEffectContinuations'] | null;
    preparedStemImports: AgentRun['preparedStemImports'];
    workLeases: AgentRun['workLeases'] | null;
    contextEvidence: AgentRun['contextEvidence'];
    contextEvidenceHasStaleSchema: boolean;
    cancellationGeneration: number | null;
    requestedAt: number | null | undefined;
    cancellationReason: string | null | undefined;
    consumerAcknowledgedAt: number | null | undefined;
    transportAcknowledgedAt: number | null | undefined;
    backendAcknowledgedAt: number | null | undefined;
    manualResumeRequired: unknown;
    manualResumeReason: string | null | undefined;
    manualResumeWorkIds: string[] | null;
    manualResumeRequiredAt: number | null | undefined;
    createGrant: unknown;
    deleteGrant: unknown;
    routingGrant: unknown;
    tempoGrant: unknown;
    masterGrant: unknown;
    fileGrant: unknown;
    audioUploadGrant: unknown;
    remoteGenerationGrant: unknown;
    autoCommitGrant: unknown;
};

type AgentRunValidFields = {
    runId: string;
    request: string;
    createdAt: number;
    updatedAt: number;
    mode: AgentRun['mode'];
    phase: AgentRun['phase'];
    createdRevision: string | null;
    plannedRevision: string | null;
    approvedRevision: string | null;
    committedRevision: string | null;
    targetIds: string[];
    targetRanges: Array<{ startBeat: number; endBeat: number }>;
    protectedTargetIds: string[];
    protectedRanges: Array<{ startBeat: number; endBeat: number }>;
    allowedOperationPrefixes: string[];
    limits: Record<string, number>;
    consumed: Record<string, number>;
    budgetAttempts: AgentRun['budgetAttempts'];
    plan: AgentRun['plan'];
    decision: AgentRun['decision'];
    batches: AgentRun['batches'];
    receipts: AgentRun['receipts'];
    renders: AgentRun['renders'];
    analyses: AgentRun['analyses'];
    modelRoute: AgentRun['modelRoute'];
    providerUsage: AgentRun['providerUsage'];
    errors: AgentRun['errors'];
    saga: AgentRun['saga'];
    committedWork: AgentRun['committedWork'];
    retriableWork: AgentRun['retriableWork'];
    temporaryAssets: AgentRun['temporaryAssets'];
    pendingEffectContinuations: AgentRun['pendingEffectContinuations'];
    workLeases: AgentRun['workLeases'];
    cancellationGeneration: number;
    requestedAt: number | null;
    cancellationReason: string | null;
    consumerAcknowledgedAt: number | null;
    transportAcknowledgedAt: number | null;
    backendAcknowledgedAt: number | null;
    manualResumeRequired: boolean;
    manualResumeReason: string | null;
    manualResumeWorkIds: string[];
    manualResumeRequiredAt: number | null;
    createGrant: boolean;
    deleteGrant: boolean;
    routingGrant: boolean;
    tempoGrant: boolean;
    masterGrant: boolean;
    fileGrant: boolean;
    audioUploadGrant: boolean;
    remoteGenerationGrant: boolean;
    autoCommitGrant: boolean;
};

function areAgentRunFieldsValid(
    value: UnknownRecord,
    fields: AgentRunFields
): fields is AgentRunFields & AgentRunValidFields {
    const invalid = [
        fields.runId === null,
        fields.request === null,
        fields.createdAt === null,
        fields.updatedAt === null,
        fields.mode === undefined,
        fields.phase === undefined,
        fields.createdRevision === undefined,
        fields.plannedRevision === undefined,
        fields.approvedRevision === undefined,
        fields.committedRevision === undefined,
        fields.targetIds === null,
        fields.targetRanges === null,
        fields.protectedTargetIds === null,
        fields.protectedRanges === null,
        fields.allowedOperationPrefixes === null,
        fields.limits === null,
        fields.consumed === null,
        fields.budgetAttempts === null,
        fields.plan === undefined,
        fields.decision === undefined,
        fields.batches === null,
        fields.receipts === null,
        fields.renders === null,
        fields.analyses === null,
        fields.modelRoute === null,
        fields.providerUsage === null,
        fields.errors === null,
        fields.saga === null,
        fields.committedWork === null,
        fields.retriableWork === null,
        fields.temporaryAssets === null,
        fields.pendingEffectContinuations === null,
        fields.workLeases === null,
        fields.contextEvidence === null &&
            value.contextEvidence !== undefined &&
            value.contextEvidence !== null &&
            !fields.contextEvidenceHasStaleSchema,
        fields.cancellationGeneration === null,
        fields.requestedAt === undefined,
        fields.cancellationReason === undefined,
        fields.consumerAcknowledgedAt === undefined,
        fields.transportAcknowledgedAt === undefined,
        fields.backendAcknowledgedAt === undefined,
        typeof fields.manualResumeRequired !== 'boolean',
        fields.manualResumeReason === undefined,
        fields.manualResumeWorkIds === null,
        fields.manualResumeRequiredAt === undefined,
        typeof fields.createGrant !== 'boolean',
        typeof fields.deleteGrant !== 'boolean',
        typeof fields.routingGrant !== 'boolean',
        typeof fields.tempoGrant !== 'boolean',
        typeof fields.masterGrant !== 'boolean',
        typeof fields.fileGrant !== 'boolean',
        typeof fields.audioUploadGrant !== 'boolean',
        typeof fields.remoteGenerationGrant !== 'boolean',
        typeof fields.autoCommitGrant !== 'boolean',
    ];
    return !invalid.some(Boolean);
}

function readAgentRunFields(value: UnknownRecord & AgentRunRecordShapes): AgentRunFields {
    const contextEvidenceHasStaleSchema =
        isRecord(value.contextEvidence) && value.contextEvidence.schemaVersion !== AGENT_CONTEXT_SCHEMA_VERSION;
    let contextEvidence: AgentRun['contextEvidence'];
    if (value.contextEvidence === undefined || contextEvidenceHasStaleSchema) {
        contextEvidence = null;
    } else {
        contextEvidence = readAgentContextEvidence(value.contextEvidence);
    }
    let pendingEffectContinuations: AgentRun['pendingEffectContinuations'] | null;
    if (value.pendingEffectContinuations === undefined) {
        pendingEffectContinuations = [];
    } else {
        pendingEffectContinuations = readCollection(value.pendingEffectContinuations, readPendingEffectContinuation);
    }
    return {
        runId: readString(value.runId),
        request: readBlankableText(value.request),
        createdAt: readTimestamp(value.createdAt),
        updatedAt: readTimestamp(value.updatedAt),
        mode: AGENT_EXECUTION_MODES.find((candidate) => candidate === value.mode),
        phase: AGENT_RUN_PHASES.find((candidate) => candidate === value.phase),
        storedActiveSince: readNullableTimestamp(value.activeSince),
        createdRevision: readNullableString(value.revisions.created),
        plannedRevision: readNullableString(value.revisions.planned),
        approvedRevision: readNullableString(value.revisions.approved),
        committedRevision: readNullableString(value.revisions.committed),
        targetIds: readStringArray(value.scope.targetIds),
        targetRanges: readRanges(value.scope.targetRanges, true),
        protectedTargetIds: readStringArray(value.scope.protectedTargetIds),
        protectedRanges: readRanges(value.scope.protectedRanges, false),
        allowedOperationPrefixes: readStringArray(value.grants.allowedOperationPrefixes),
        limits: readNumberRecord(value.budgets.limits),
        consumed: readNumberRecord(value.budgets.consumed),
        budgetAttempts: readBudgetAttempts(value.budgetAttempts),
        plan: readAgentRunPlan(value.plan, {
            targetIds: readStringArray(value.scope.targetIds) ?? [],
            targetRanges: readRanges(value.scope.targetRanges, true) ?? [],
            protectedTargetIds: readStringArray(value.scope.protectedTargetIds) ?? [],
            protectedRanges: readRanges(value.scope.protectedRanges, false) ?? [],
        }),
        decision: readAgentRunDecision(value.decision),
        resume: readAgentRunResume(value.resume),
        batches: readCollection(value.batches, readBatch),
        receipts: readCollection(value.receipts, readReceipt),
        renders: readCollection(value.renders, readArtifact),
        analyses: readCollection(value.analyses, readArtifact),
        providerUsage: readCollection(value.providerUsage, readProviderUsage),
        modelRoute: readAgentRunModelRoute(value.modelRoute),
        errors: readCollection(value.errors, readError),
        saga: readSaga(value.saga),
        committedWork: readCollection(value.committedWork, readCommittedWork),
        retriableWork: readCollection(value.retriableWork, readRetriableWork),
        temporaryAssets: readCollection(value.temporaryAssets, readTemporaryAsset),
        pendingEffectContinuations,
        preparedStemImports: readPreparedStemImportRecoveries(value.preparedStemImports),
        workLeases: readCollection(value.workLeases, readWorkLease),
        contextEvidence,
        contextEvidenceHasStaleSchema,
        cancellationGeneration: readNonNegativeInteger(value.cancellation.generation),
        requestedAt: readNullableTimestamp(value.cancellation.requestedAt),
        cancellationReason: readNullableString(value.cancellation.reason),
        consumerAcknowledgedAt: readNullableTimestamp(value.cancellation.consumerAcknowledgedAt),
        transportAcknowledgedAt: readNullableTimestamp(value.cancellation.transportAcknowledgedAt),
        backendAcknowledgedAt: readNullableTimestamp(value.cancellation.backendAcknowledgedAt),
        manualResumeRequired: value.manualResume.required,
        manualResumeReason: readNullableString(value.manualResume.reason),
        manualResumeWorkIds: readStringArray(value.manualResume.workIds),
        manualResumeRequiredAt: readNullableTimestamp(value.manualResume.requiredAt),
        createGrant: value.grants.create,
        deleteGrant: value.grants.delete,
        routingGrant: value.grants.routing,
        tempoGrant: value.grants.tempo,
        masterGrant: value.grants.master,
        fileGrant: value.grants.file,
        audioUploadGrant: value.grants.audioUpload,
        remoteGenerationGrant: value.grants.remoteGeneration,
        autoCommitGrant: value.grants.autoCommit,
    };
}

function buildAgentRun(fields: AgentRunFields & AgentRunValidFields): AgentRun {
    let activeSince = fields.storedActiveSince;
    if (activeSince === undefined) {
        if (AGENT_RUN_ACTIVE_PHASES.has(fields.phase)) {
            activeSince = fields.createdAt;
        } else {
            activeSince = null;
        }
    }
    return {
        schemaVersion: AGENT_RUN_SCHEMA_VERSION,
        runId: fields.runId,
        request: fields.request,
        mode: fields.mode,
        phase: fields.phase,
        revisions: {
            created: fields.createdRevision,
            planned: fields.plannedRevision,
            approved: fields.approvedRevision,
            committed: fields.committedRevision,
        },
        scope: {
            targetIds: fields.targetIds,
            targetRanges: fields.targetRanges,
            protectedTargetIds: fields.protectedTargetIds,
            protectedRanges: fields.protectedRanges,
        },
        grants: {
            allowedOperationPrefixes: fields.allowedOperationPrefixes,
            create: fields.createGrant,
            delete: fields.deleteGrant,
            routing: fields.routingGrant,
            tempo: fields.tempoGrant,
            master: fields.masterGrant,
            file: fields.fileGrant,
            audioUpload: fields.audioUploadGrant,
            remoteGeneration: fields.remoteGenerationGrant,
            autoCommit: fields.autoCommitGrant,
        },
        budgets: { limits: fields.limits, consumed: fields.consumed },
        budgetAttempts: fields.budgetAttempts,
        plan: fields.plan,
        decision: fields.decision,
        resume: fields.resume,
        batches: fields.batches,
        receipts: fields.receipts,
        renders: fields.renders,
        analyses: fields.analyses,
        modelRoute: fields.modelRoute,
        providerUsage: fields.providerUsage,
        errors: fields.errors,
        saga: fields.saga,
        cancellation: {
            generation: fields.cancellationGeneration,
            requestedAt: fields.requestedAt,
            reason: fields.cancellationReason,
            consumerAcknowledgedAt: fields.consumerAcknowledgedAt,
            transportAcknowledgedAt: fields.transportAcknowledgedAt,
            backendAcknowledgedAt: fields.backendAcknowledgedAt,
        },
        committedWork: fields.committedWork,
        retriableWork: fields.retriableWork,
        temporaryAssets: fields.temporaryAssets,
        pendingEffectContinuations: fields.pendingEffectContinuations,
        preparedStemImports: fields.preparedStemImports,
        manualResume: {
            required: fields.manualResumeRequired,
            reason: fields.manualResumeReason,
            workIds: fields.manualResumeWorkIds,
            requiredAt: fields.manualResumeRequiredAt,
        },
        workLeases: fields.workLeases,
        contextEvidence: fields.contextEvidence,
        createdAt: fields.createdAt,
        activeSince,
        updatedAt: fields.updatedAt,
    };
}

export function readAgentRun(value: unknown): AgentRun | null {
    if (!isRecord(value)) {
        return null;
    }
    if (value.schemaVersion !== AGENT_RUN_SCHEMA_VERSION) {
        return null;
    }
    if (!hasAgentRunRecordShapes(value)) {
        return null;
    }
    const fields = readAgentRunFields(value);
    if (!areAgentRunFieldsValid(value, fields)) {
        return null;
    }
    return buildAgentRun(fields);
}

/** The run as the next launch reads it back from storage; `null` when the reader drops it whole. */
export function readRestoredAgentRun(run: AgentRun): AgentRun | null {
    return readAgentRun(run);
}
