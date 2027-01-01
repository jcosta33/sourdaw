import { AGENT_RUN_PREPARED_STEM_IMPORT_RECOVERY_SCHEMA_VERSION } from '../../models/AgentRun';
import { MAX_COLLECTION_LENGTH } from '../../models/AgentRunPlanBounds';

import { readReceipt } from './readAgentRunRecords';
import {
    isRecord,
    readCollection,
    readNonNegativeInteger,
    readNullableString,
    readNullableTimestamp,
    readString,
    readStringArray,
    readTimestamp,
} from './readPrimitives';

import type {
    AgentRunCommittedWork,
    AgentRunPreparedStemImportRecovery,
    AgentRunPreparedStemImportRecoveryCapsule,
    AgentRunRetriableWork,
    AgentRunSaga,
    AgentRunSagaStep,
    AgentRunTemporaryAsset,
    AgentRunWorkLease,
} from '../../models/AgentRun';
import type { UnknownRecord } from './readPrimitives';

const SAGA_STEP_OWNERS: AgentRunSagaStep['owner'][] = [
    'provider',
    'command',
    'render',
    'analysis',
    'import',
    'external-effect',
];

const SAGA_STEP_STATES: AgentRunSagaStep['state'][] = [
    'pending',
    'external-pending',
    'committed',
    'compensated',
    'uncompensated',
    'manual-repair',
    'reviewed',
];

const WORK_LEASE_OWNER_KINDS: AgentRunWorkLease['ownerKind'][] = [
    'provider',
    'command',
    'render',
    'analysis',
    'cleanup',
];

const WORK_LEASE_TERMINAL_STATES: Array<Exclude<AgentRunWorkLease['terminalState'], null>> = [
    'completed',
    'failed',
    'cancelled',
    'orphaned',
];

function readSagaManualReviewDisposition(value: unknown): AgentRunSagaStep['manualReviewDisposition'] | undefined {
    if (value === 'accepted' || value === 'discarded' || value === 'missing-evidence') {
        return value;
    }
    return undefined;
}

function isSagaStepManualReviewDispositionValid(
    state: AgentRunSagaStep['state'],
    raw: unknown,
    disposition: AgentRunSagaStep['manualReviewDisposition'] | undefined
): boolean {
    if (state === 'reviewed') {
        return disposition !== undefined;
    }
    return raw === undefined;
}

type SagaStepFields = {
    stepId: string | null;
    workId: string | null;
    receiptIdentity: string | null | undefined;
    updatedAt: number | null;
    relatedArtifactIds: string[] | null;
    order: number | null;
    owner: unknown;
    state: unknown;
    compensationAvailable: unknown;
    attempts: number | null;
    lastError: string | null | undefined;
};

type SagaStepValidFields = {
    stepId: string;
    workId: string;
    receiptIdentity: string | null;
    updatedAt: number;
    relatedArtifactIds: string[];
    order: number;
    owner: AgentRunSagaStep['owner'];
    state: AgentRunSagaStep['state'];
    compensationAvailable: boolean;
    attempts: number;
    lastError: string | null;
};

function areSagaStepFieldsValid(fields: SagaStepFields): fields is SagaStepFields & SagaStepValidFields {
    const invalid = [
        fields.stepId === null,
        fields.workId === null,
        fields.receiptIdentity === undefined,
        fields.updatedAt === null,
        fields.relatedArtifactIds === null,
        fields.order === null,
        fields.attempts === null,
        fields.lastError === undefined,
        typeof fields.compensationAvailable !== 'boolean',
        !(typeof fields.owner === 'string' && (SAGA_STEP_OWNERS as readonly string[]).includes(fields.owner)),
        !(typeof fields.state === 'string' && (SAGA_STEP_STATES as readonly string[]).includes(fields.state)),
    ];
    return !invalid.some(Boolean);
}

export function readSagaStep(value: unknown): AgentRunSagaStep | null {
    if (!isRecord(value)) {
        return null;
    }
    if (!isRecord(value.compensation)) {
        return null;
    }
    const fields: SagaStepFields = {
        stepId: readString(value.stepId),
        workId: readString(value.workId),
        receiptIdentity: readNullableString(value.receiptIdentity),
        updatedAt: readTimestamp(value.updatedAt),
        relatedArtifactIds: readStringArray(value.relatedArtifactIds),
        order: readNonNegativeInteger(value.order),
        owner: value.owner,
        state: value.state,
        compensationAvailable: value.compensation.available,
        attempts: readNonNegativeInteger(value.compensation.attempts),
        lastError: readNullableString(value.compensation.lastError),
    };
    if (!areSagaStepFieldsValid(fields)) {
        return null;
    }
    const disposition = readSagaManualReviewDisposition(value.manualReviewDisposition);
    if (!isSagaStepManualReviewDispositionValid(fields.state, value.manualReviewDisposition, disposition)) {
        return null;
    }
    const dispositionFields: Pick<AgentRunSagaStep, 'manualReviewDisposition'> = {};
    if (disposition !== undefined) {
        dispositionFields.manualReviewDisposition = disposition;
    }
    const step: AgentRunSagaStep = {
        stepId: fields.stepId,
        order: fields.order,
        owner: fields.owner,
        workId: fields.workId,
        receiptIdentity: fields.receiptIdentity,
        state: fields.state,
        compensation: {
            available: fields.compensationAvailable,
            attempts: fields.attempts,
            lastError: fields.lastError,
        },
        relatedArtifactIds: fields.relatedArtifactIds,
        ...dispositionFields,
        updatedAt: fields.updatedAt,
    };
    return step;
}

export function readSaga(value: unknown): AgentRunSaga | null {
    if (value === undefined) {
        return { schemaVersion: 1, steps: [] };
    }
    if (!isRecord(value) || value.schemaVersion !== 1) {
        return null;
    }
    const steps = readCollection(value.steps, readSagaStep);
    return steps === null ? null : { schemaVersion: 1, steps };
}

export function readCommittedWork(value: unknown): AgentRunCommittedWork | null {
    return readReceipt(value);
}

export function readRetriableWork(value: unknown): AgentRunRetriableWork | null {
    if (!isRecord(value)) {
        return null;
    }
    const workId = readString(value.workId);
    const idempotencyKey = readString(value.idempotencyKey);
    const receiptIdentity = readString(value.receiptIdentity);
    if (
        workId === null ||
        idempotencyKey === null ||
        receiptIdentity === null ||
        typeof value.idempotent !== 'boolean' ||
        typeof value.retriable !== 'boolean'
    ) {
        return null;
    }
    return {
        workId,
        idempotencyKey,
        receiptIdentity,
        idempotent: value.idempotent,
        retriable: value.retriable,
    };
}

export function readTemporaryAsset(value: unknown): AgentRunTemporaryAsset | null {
    if (!isRecord(value)) {
        return null;
    }
    const assetId = readString(value.assetId);
    const cleanupOwner = readString(value.cleanupOwner);
    const createdAt = readTimestamp(value.createdAt);
    const kinds: AgentRunTemporaryAsset['kind'][] = ['render', 'analysis', 'import', 'other'];
    const statuses: AgentRunTemporaryAsset['status'][] = ['live', 'cleanup-pending', 'released'];
    if (
        assetId === null ||
        cleanupOwner === null ||
        createdAt === null ||
        !(typeof value.kind === 'string' && (kinds as readonly string[]).includes(value.kind)) ||
        !(typeof value.status === 'string' && (statuses as readonly string[]).includes(value.status))
    ) {
        return null;
    }
    return {
        assetId,
        kind: value.kind as AgentRunTemporaryAsset['kind'],
        cleanupOwner,
        status: value.status as AgentRunTemporaryAsset['status'],
        createdAt,
    };
}

function hasPreparedStemImportRecoveryHeader(value: unknown): value is UnknownRecord & { resources: unknown[] } {
    if (!isRecord(value)) {
        return false;
    }
    if (value.schemaVersion !== AGENT_RUN_PREPARED_STEM_IMPORT_RECOVERY_SCHEMA_VERSION) {
        return false;
    }
    if (!Array.isArray(value.resources)) {
        return false;
    }
    if (value.resources.length === 0) {
        return false;
    }
    if (value.resources.length > MAX_COLLECTION_LENGTH) {
        return false;
    }
    return true;
}

export function readPreparedStemImportRecovery(value: unknown): AgentRunPreparedStemImportRecovery | null {
    if (!hasPreparedStemImportRecoveryHeader(value)) {
        return null;
    }
    const batchId = readString(value.batchId);
    const serializedCommandBatch = readString(value.serializedCommandBatch);
    const resources: AgentRunPreparedStemImportRecovery['resources'] = [];
    const resourceIds = new Set<string>();
    for (const candidate of value.resources) {
        if (!isRecord(candidate)) {
            return null;
        }
        const audioBufferId = readString(candidate.audioBufferId);
        const assetLeaseId = readNullableString(candidate.assetLeaseId);
        if (audioBufferId === null || assetLeaseId === undefined || resourceIds.has(audioBufferId)) {
            return null;
        }
        resourceIds.add(audioBufferId);
        resources.push({ audioBufferId, assetLeaseId });
    }
    if (batchId === null) {
        return null;
    }
    if (serializedCommandBatch === null) {
        return null;
    }
    return {
        schemaVersion: AGENT_RUN_PREPARED_STEM_IMPORT_RECOVERY_SCHEMA_VERSION,
        batchId,
        serializedCommandBatch,
        resources,
    };
}

export function readPreparedStemImportRecoveries(value: unknown): AgentRunPreparedStemImportRecovery[] {
    if (value === undefined) {
        return [];
    }
    if (!Array.isArray(value) || value.length > MAX_COLLECTION_LENGTH) {
        return [];
    }
    const recoveries: AgentRunPreparedStemImportRecovery[] = [];
    const batchIds = new Set<string>();
    const resourceIds = new Set<string>();
    for (const candidate of value) {
        const recovery = readPreparedStemImportRecovery(candidate);
        if (
            !recovery ||
            batchIds.has(recovery.batchId) ||
            recovery.resources.some((resource) => resourceIds.has(resource.audioBufferId))
        ) {
            return [];
        }
        batchIds.add(recovery.batchId);
        for (const resource of recovery.resources) {
            resourceIds.add(resource.audioBufferId);
        }
        recoveries.push(recovery);
    }
    return recoveries;
}

function readPreparedStemCapsuleStatus(value: unknown): 'pending' | 'manual-repair' | null {
    if (value === 'pending' || value === 'manual-repair') {
        return value;
    }
    return null;
}

function isPreparedStemCapsuleStatusConsistent(
    status: 'pending' | 'manual-repair',
    lastError: string | null,
    manualRepairRequiredAt: number | null
): boolean {
    if (status === 'pending') {
        return lastError === null && manualRepairRequiredAt === null;
    }
    return lastError !== null && manualRepairRequiredAt !== null;
}

export function readPreparedStemImportRecoveryCapsule(
    value: unknown
): AgentRunPreparedStemImportRecoveryCapsule | null {
    const recovery = readPreparedStemImportRecovery(value);
    if (recovery === null) {
        return null;
    }
    if (!isRecord(value)) {
        return null;
    }
    const runId = readString(value.runId);
    const lastError = readNullableString(value.lastError);
    const manualRepairRequiredAt = readNullableTimestamp(value.manualRepairRequiredAt);
    if (runId === null) {
        return null;
    }
    if (lastError === undefined) {
        return null;
    }
    if (manualRepairRequiredAt === undefined) {
        return null;
    }
    const status = readPreparedStemCapsuleStatus(value.status);
    if (status === null) {
        return null;
    }
    if (!isPreparedStemCapsuleStatusConsistent(status, lastError, manualRepairRequiredAt)) {
        return null;
    }
    return {
        ...recovery,
        runId,
        status,
        lastError,
        manualRepairRequiredAt,
    };
}

export function preparedStemImportRecoveryIdentity(runId: string, batchId: string): string {
    return `${runId}\u0000${batchId}`;
}

function readWorkLeaseTerminalState(value: unknown): AgentRunWorkLease['terminalState'] | undefined {
    if (value === null) {
        return null;
    }
    return WORK_LEASE_TERMINAL_STATES.find((candidate) => candidate === value);
}

type WorkLeaseFields = {
    runId: string | null;
    leaseId: string | null;
    workId: string | null;
    attempt: number | null;
    idempotencyKey: string | null;
    receiptIdentity: string | null;
    cleanupOwner: string | null;
    cancellationGeneration: number | null;
    claimedAt: number | null;
    settledAt: number | null | undefined;
    terminalState: AgentRunWorkLease['terminalState'] | undefined;
    ownerKind: unknown;
    idempotent: unknown;
    retriable: unknown;
};

type WorkLeaseValidFields = {
    runId: string;
    leaseId: string;
    workId: string;
    attempt: number;
    idempotencyKey: string;
    receiptIdentity: string;
    cleanupOwner: string;
    cancellationGeneration: number;
    claimedAt: number;
    settledAt: number | null;
    terminalState: AgentRunWorkLease['terminalState'];
    ownerKind: AgentRunWorkLease['ownerKind'];
    idempotent: boolean;
    retriable: boolean;
};

function areWorkLeaseFieldsValid(fields: WorkLeaseFields): fields is WorkLeaseFields & WorkLeaseValidFields {
    const invalid = [
        fields.leaseId === null,
        fields.runId === null,
        fields.workId === null,
        fields.attempt === null,
        fields.attempt !== null && fields.attempt < 1,
        fields.idempotencyKey === null,
        fields.receiptIdentity === null,
        fields.cleanupOwner === null,
        fields.cancellationGeneration === null,
        fields.claimedAt === null,
        fields.settledAt === undefined,
        fields.terminalState === undefined,
        typeof fields.idempotent !== 'boolean',
        typeof fields.retriable !== 'boolean',
        !(
            typeof fields.ownerKind === 'string' &&
            (WORK_LEASE_OWNER_KINDS as readonly string[]).includes(fields.ownerKind)
        ),
    ];
    return !invalid.some(Boolean);
}

export function readWorkLease(value: unknown): AgentRunWorkLease | null {
    if (!isRecord(value)) {
        return null;
    }
    const fields: WorkLeaseFields = {
        runId: readString(value.runId),
        leaseId: readString(value.leaseId),
        workId: readString(value.workId),
        attempt: readNonNegativeInteger(value.attempt),
        idempotencyKey: readString(value.idempotencyKey),
        receiptIdentity: readString(value.receiptIdentity),
        cleanupOwner: readString(value.cleanupOwner),
        cancellationGeneration: readNonNegativeInteger(value.cancellationGeneration),
        claimedAt: readTimestamp(value.claimedAt),
        settledAt: readNullableTimestamp(value.settledAt),
        terminalState: readWorkLeaseTerminalState(value.terminalState),
        ownerKind: value.ownerKind,
        idempotent: value.idempotent,
        retriable: value.retriable,
    };
    if (!areWorkLeaseFieldsValid(fields)) {
        return null;
    }
    return {
        leaseId: fields.leaseId,
        runId: fields.runId,
        workId: fields.workId,
        attempt: fields.attempt,
        ownerKind: fields.ownerKind,
        cancellationGeneration: fields.cancellationGeneration,
        idempotencyKey: fields.idempotencyKey,
        receiptIdentity: fields.receiptIdentity,
        cleanupOwner: fields.cleanupOwner,
        idempotent: fields.idempotent,
        retriable: fields.retriable,
        claimedAt: fields.claimedAt,
        terminalState: fields.terminalState,
        settledAt: fields.settledAt,
    };
}
