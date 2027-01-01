import { AGENT_RUN_ERROR_CATEGORIES } from '../../models/AgentRun';
import { getPendingEffectRecoveryPolicy } from '../../models/GetPendingEffectRecoveryPolicy';

import {
    isRecord,
    MAX_SERIALIZED_BATCH_LENGTH,
    readCollection,
    readCommandBatchAuthority,
    readNullableString,
    readString,
    readStringArray,
    readTimestamp,
} from './readPrimitives';

import type {
    AgentRunArtifact,
    AgentRunBatch,
    AgentRunError,
    AgentRunPendingEffect,
    AgentRunPendingEffectContinuation,
    AgentRunPendingEffectRecovery,
    AgentRunReceipt,
} from '../../models/AgentRun';
import type { UnknownRecord } from './readPrimitives';

export function readPendingEffect(value: unknown): AgentRunPendingEffect | null {
    if (!isRecord(value)) {
        return null;
    }
    const commandId = readString(value.commandId);
    const operation = readString(value.operation);
    const reason = readString(value.reason);
    if (commandId === null || operation === null || reason === null || value.state !== 'pending') {
        return null;
    }
    if (value.kind === 'runtime-graph') {
        if (value.remediation !== 'retry' && value.remediation !== 'repair') {
            return null;
        }
        return {
            commandId,
            operation,
            reason,
            state: 'pending',
            kind: 'runtime-graph',
            remediation: value.remediation,
        };
    }
    if (value.kind === 'external-effect') {
        if (value.remediation !== 'reconcile' && value.remediation !== 'manual-repair') {
            return null;
        }
        return {
            commandId,
            operation,
            reason,
            state: 'pending',
            kind: 'external-effect',
            remediation: value.remediation,
        };
    }
    return null;
}

function isPendingEffectRecoveryMode(value: unknown): value is 'reconcile-batch' | 'manual-repair' {
    return value === 'reconcile-batch' || value === 'manual-repair';
}

type PendingEffectContinuationFields = {
    batchId: string;
    effects: AgentRunPendingEffect[];
    receiptIdentity: string;
    serializedBatch: string;
    authority: AgentRunPendingEffectContinuation['authority'];
    lastError: string | null;
    sourceRevision: string | undefined;
    recovery: 'reconcile-batch' | 'manual-repair';
};

function readSerializedPendingBatch(value: unknown): string | null {
    if (typeof value !== 'string') {
        return null;
    }
    if (value.length === 0 || value.length > MAX_SERIALIZED_BATCH_LENGTH) {
        return null;
    }
    return value;
}

function hasUniquePendingEffectIds(effects: readonly AgentRunPendingEffect[]): boolean {
    return new Set(effects.map(({ commandId }) => commandId)).size === effects.length;
}

function readPendingEffectContinuationFields(value: UnknownRecord): PendingEffectContinuationFields | null {
    const batchId = readString(value.batchId);
    const effects = readCollection(value.effects, readPendingEffect);
    const receiptIdentity = readString(value.receiptIdentity);
    const serializedBatch = readSerializedPendingBatch(value.serializedBatch);
    const authority = readCommandBatchAuthority(value.authority);
    const lastError = readNullableString(value.lastError);
    const sourceRevision = value.sourceRevision === undefined ? undefined : readString(value.sourceRevision);
    if (batchId === null) {
        return null;
    }
    if (effects === null) {
        return null;
    }
    if (effects.length === 0) {
        return null;
    }
    if (!hasUniquePendingEffectIds(effects)) {
        return null;
    }
    if (receiptIdentity === null) {
        return null;
    }
    if (serializedBatch === null) {
        return null;
    }
    if (authority === null) {
        return null;
    }
    if (lastError === undefined) {
        return null;
    }
    if (sourceRevision === null) {
        return null;
    }
    if (!isPendingEffectRecoveryMode(value.recovery)) {
        return null;
    }
    return {
        batchId,
        effects,
        receiptIdentity,
        serializedBatch,
        authority,
        lastError,
        sourceRevision,
        recovery: value.recovery,
    };
}

export function readPendingEffectContinuation(value: unknown): AgentRunPendingEffectContinuation | null {
    if (!isRecord(value)) {
        return null;
    }
    const fields = readPendingEffectContinuationFields(value);
    if (fields === null) {
        return null;
    }
    const recoveryPolicy = getPendingEffectRecoveryPolicy(
        fields.effects,
        fields.sourceRevision === undefined ? undefined : { sourceRevision: fields.sourceRevision }
    );
    const carriesOnlySectionRenderEffects = fields.effects.every(
        (effect) => effect.kind === 'external-effect' && effect.operation === 'renderProjectSections'
    );
    if (fields.sourceRevision !== undefined && !carriesOnlySectionRenderEffects) {
        return null;
    }
    const continuation: AgentRunPendingEffectContinuation = {
        batchId: fields.batchId,
        effects: fields.effects,
        receiptIdentity: fields.receiptIdentity,
        recovery: recoveryPolicy.recovery,
        serializedBatch: fields.serializedBatch,
        authority: fields.authority,
        lastError: fields.lastError ?? (recoveryPolicy.recovery === 'manual-repair' ? recoveryPolicy.reason : null),
    };
    if (fields.sourceRevision !== undefined) {
        continuation.sourceRevision = fields.sourceRevision;
    }
    return continuation;
}

export function readPendingEffectRecovery(value: unknown): AgentRunPendingEffectRecovery | null {
    const continuation = readPendingEffectContinuation(value);
    if (!continuation || !isRecord(value)) {
        return null;
    }
    const runId = readString(value.runId);
    if (runId === null || (value.checkpoint !== 'prepared' && value.checkpoint !== 'durable')) {
        return null;
    }
    return { ...continuation, runId, checkpoint: value.checkpoint };
}

export function readBatch(value: unknown): AgentRunBatch | null {
    if (!isRecord(value)) {
        return null;
    }
    const batchId = readString(value.batchId);
    const commandIds = readStringArray(value.commandIds);
    const receiptIdentity = readNullableString(value.receiptIdentity);
    const statuses: AgentRunBatch['status'][] = [
        'planned',
        'waiting-for-approval',
        'previewed',
        'executing',
        'committed',
        'no-op',
        'skipped',
        'failed',
        'cancelled',
    ];
    if (
        batchId === null ||
        commandIds === null ||
        receiptIdentity === undefined ||
        !(typeof value.status === 'string' && (statuses as readonly string[]).includes(value.status))
    ) {
        return null;
    }
    return { batchId, commandIds, status: value.status as AgentRunBatch['status'], receiptIdentity };
}

export function readReceipt(value: unknown): AgentRunReceipt | null {
    if (!isRecord(value)) {
        return null;
    }
    const workId = readString(value.workId);
    const receiptIdentity = readString(value.receiptIdentity);
    const revertGroupId = readNullableString(value.revertGroupId);
    const committedAt = readTimestamp(value.committedAt);
    if (workId === null || receiptIdentity === null || revertGroupId === undefined || committedAt === null) {
        return null;
    }
    return { workId, receiptIdentity, revertGroupId, committedAt };
}

export function readArtifact(value: unknown): AgentRunArtifact | null {
    if (!isRecord(value)) {
        return null;
    }
    const artifactId = readString(value.artifactId);
    const workId = readString(value.workId);
    const summary = readNullableString(value.summary);
    const statuses: AgentRunArtifact['status'][] = ['pending', 'completed', 'failed'];
    if (
        artifactId === null ||
        workId === null ||
        summary === undefined ||
        !(typeof value.status === 'string' && (statuses as readonly string[]).includes(value.status))
    ) {
        return null;
    }
    return { artifactId, workId, status: value.status as AgentRunArtifact['status'], summary };
}

function readErrorRelated(value: unknown): {
    targetIds: string[] | null;
    commandIds: string[] | null;
    workIds: string[] | null;
    receiptIdentities: string[] | null;
    artifactIds: string[] | null;
} | null {
    if (!isRecord(value)) {
        return null;
    }
    return {
        targetIds: readStringArray(value.targetIds),
        commandIds: readStringArray(value.commandIds),
        workIds: readStringArray(value.workIds),
        receiptIdentities: readStringArray(value.receiptIdentities),
        artifactIds: readStringArray(value.artifactIds),
    };
}

function hasValidErrorRelated(related: ReturnType<typeof readErrorRelated>): boolean {
    if (related === null) {
        return false;
    }
    if (related.targetIds === null) {
        return false;
    }
    if (related.commandIds === null) {
        return false;
    }
    if (related.workIds === null) {
        return false;
    }
    if (related.receiptIdentities === null) {
        return false;
    }
    if (related.artifactIds === null) {
        return false;
    }
    return true;
}

function hasValidErrorRemediation(remediation: UnknownRecord | null): boolean {
    if (remediation === null) {
        return false;
    }
    if (!(
        typeof remediation.retry === 'string' &&
        (['never', 'read-only', 'owner-proven-idempotent'] as const as readonly string[]).includes(remediation.retry)
    )) {
        return false;
    }
    if (!(
        typeof remediation.userAction === 'string' &&
        (
            [
                'none',
                'review-scope',
                'resolve-conflict',
                'retry-later',
                'manual-repair',
                'reconfigure',
            ] as const as readonly string[]
        ).includes(remediation.userAction)
    )) {
        return false;
    }
    if (!(
        typeof remediation.compensation === 'string' &&
        (
            [
                'not-needed',
                'available',
                'attempted',
                'completed',
                'uncompensated',
                'manual-repair',
            ] as const as readonly string[]
        ).includes(remediation.compensation)
    )) {
        return false;
    }
    return true;
}

function hasValidErrorExtension(input: {
    category: AgentRunError['category'];
    related: ReturnType<typeof readErrorRelated>;
    remediation: UnknownRecord | null;
    cause: UnknownRecord | null;
}): boolean {
    if (input.category === undefined) {
        return false;
    }
    if (!hasValidErrorRelated(input.related)) {
        return false;
    }
    if (!hasValidErrorRemediation(input.remediation)) {
        return false;
    }
    if (input.cause === null) {
        return false;
    }
    if (input.cause.kind !== 'known-domain' && input.cause.kind !== 'unknown-internal') {
        return false;
    }
    return readString(input.cause.source) !== null;
}

export function readError(value: unknown): AgentRunError | null {
    if (!isRecord(value)) {
        return null;
    }
    const code = readString(value.code);
    const message = readString(value.message);
    const occurredAt = readTimestamp(value.occurredAt);
    const workId = readNullableString(value.workId);
    if (code === null) {
        return null;
    }
    if (message === null) {
        return null;
    }
    if (occurredAt === null) {
        return null;
    }
    if (typeof value.retriable !== 'boolean') {
        return null;
    }
    if (workId === undefined) {
        return null;
    }
    const category = AGENT_RUN_ERROR_CATEGORIES.find((candidate) => candidate === value.category);
    const related = readErrorRelated(value.related);
    const remediation = isRecord(value.remediation) ? value.remediation : null;
    const cause = isRecord(value.cause) ? value.cause : null;
    const basic: AgentRunError = {
        code,
        message,
        occurredAt,
        retriable: value.retriable,
        workId,
    };
    if (!hasValidErrorExtension({ category, related, remediation, cause })) {
        return basic;
    }
    return {
        ...basic,
        category,
        related: related as NonNullable<AgentRunError['related']>,
        remediation: remediation as NonNullable<AgentRunError['remediation']>,
        cause: { kind: cause?.kind, source: cause?.source as string } as NonNullable<AgentRunError['cause']>,
    };
}
