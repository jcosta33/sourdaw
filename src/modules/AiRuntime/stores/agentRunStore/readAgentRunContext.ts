import { AGENT_CONTEXT_SCHEMA_VERSION } from '../../models/AgentContext';
import {
    APPLICATION_TOOL_RECEIPT_MAX_BYTES,
    measureApplicationToolReceiptBytes,
} from '../../models/ApplicationOwnedTool';
import { THREAD_COMMIT_STANDINGS } from '../../models/ThreadContext';

import {
    isRecord,
    readCollection,
    readNonNegativeInteger,
    readNullableString,
    readNumberRecord,
    readString,
    readStringArray,
} from './readPrimitives';

import type { AgentContextEvidence, AgentContextProjectSnapshot } from '../../models/AgentContext';
import type { ApplicationToolReceipt } from '../../models/ApplicationOwnedTool';
import type { ThreadCommitStanding, ThreadContextEvidence } from '../../models/ThreadContext';
import type { UnknownRecord } from './readPrimitives';

/** A stored receipt reads back only within the per-call bound it was created under. */
export function readApplicationToolReceipt(value: unknown): ApplicationToolReceipt | null {
    const receipt = readApplicationToolReceiptFields(value);
    return receipt !== null && measureApplicationToolReceiptBytes(receipt) <= APPLICATION_TOOL_RECEIPT_MAX_BYTES
        ? receipt
        : null;
}

function readApplicationToolReceiptStatus(value: UnknownRecord): 'success' | 'failure' | null {
    const status = value.status;
    if (status === 'success' || status === 'failure') {
        return status;
    }
    return null;
}

function readApplicationToolReceiptText(value: UnknownRecord): {
    callId: string;
    toolName: string;
    revision: string | null;
    summary: string;
    warnings: string[];
} | null {
    const callId = readString(value.callId);
    const toolName = readString(value.toolName);
    const revision = readNullableString(value.revision);
    const summary = readString(value.summary);
    const warnings = readStringArray(value.warnings);
    if (callId === null) {
        return null;
    }
    if (toolName === null) {
        return null;
    }
    if (revision === undefined) {
        return null;
    }
    if (summary === null) {
        return null;
    }
    if (warnings === null) {
        return null;
    }
    return { callId, toolName, revision, summary, warnings };
}

function readApplicationToolReceiptOrigin(
    value: UnknownRecord
): { origin: 'application-verification' | undefined } | null {
    const origin = value.origin;
    if (origin === undefined) {
        return { origin: undefined };
    }
    if (origin === 'application-verification') {
        return { origin };
    }
    return null;
}

function isApplicationToolReceiptOriginAllowed(
    origin: 'application-verification' | undefined,
    toolName: string
): boolean {
    if (origin === undefined) {
        return true;
    }
    return toolName === 'analysis.measure';
}

function readApplicationToolReceiptTurn(
    value: UnknownRecord,
    origin: 'application-verification' | undefined,
    toolName: string
): { turn: number } | null {
    const turn = readNonNegativeInteger(value.turn);
    if (turn === null) {
        return null;
    }
    if (turn >= 1) {
        return { turn };
    }
    if (turn === 0 && origin === 'application-verification' && toolName === 'analysis.measure') {
        return { turn };
    }
    return null;
}

function readApplicationToolReceiptError(value: unknown): { error: ApplicationToolReceipt['error'] } | null {
    if (value === null) {
        return { error: null };
    }
    if (!isRecord(value)) {
        return null;
    }
    const code = readString(value.code);
    const safeMessage = readString(value.safeMessage);
    if (code === null) {
        return null;
    }
    if (safeMessage === null) {
        return null;
    }
    if (typeof value.retryable !== 'boolean') {
        return null;
    }
    return { error: { code, safeMessage, retryable: value.retryable } };
}

function isApplicationToolReceiptErrorConsistent(
    status: 'success' | 'failure',
    error: ApplicationToolReceipt['error']
): boolean {
    if (status === 'success') {
        return error === null;
    }
    return error !== null;
}

export function readApplicationToolReceiptFields(value: unknown): ApplicationToolReceipt | null {
    if (!isRecord(value)) {
        return null;
    }
    if (value.schema !== 'sourdaw.application-tool-receipt') {
        return null;
    }
    if (value.schemaVersion !== 1) {
        return null;
    }
    const status = readApplicationToolReceiptStatus(value);
    if (status === null) {
        return null;
    }
    const originResult = readApplicationToolReceiptOrigin(value);
    if (originResult === null) {
        return null;
    }
    const origin = originResult.origin;
    const text = readApplicationToolReceiptText(value);
    if (text === null) {
        return null;
    }
    if (!isApplicationToolReceiptOriginAllowed(origin, text.toolName)) {
        return null;
    }
    const turnResult = readApplicationToolReceiptTurn(value, origin, text.toolName);
    if (turnResult === null) {
        return null;
    }
    const errorResult = readApplicationToolReceiptError(value.error);
    if (errorResult === null) {
        return null;
    }
    if (!isApplicationToolReceiptErrorConsistent(status, errorResult.error)) {
        return null;
    }
    const receipt: ApplicationToolReceipt = {
        schema: 'sourdaw.application-tool-receipt',
        schemaVersion: 1,
        callId: text.callId,
        toolName: text.toolName,
        turn: turnResult.turn,
        status,
        revision: text.revision,
        data: structuredClone(value.data),
        summary: text.summary,
        warnings: text.warnings,
        error: errorResult.error,
    };
    if (origin !== undefined) {
        return { ...receipt, origin };
    }
    return receipt;
}

export function isThreadCommitStanding(value: unknown): value is ThreadCommitStanding {
    return typeof value === 'string' && (THREAD_COMMIT_STANDINGS as readonly string[]).includes(value);
}

/** A recorded standing, `null` for a thread with no commit, or `undefined` when the value is neither. */
export function readCommitStanding(value: unknown): ThreadCommitStanding | null | undefined {
    if (value === null) {
        return null;
    }
    return isThreadCommitStanding(value) ? value : undefined;
}

function readThreadContextEvidenceCounts(value: UnknownRecord): {
    requestCount: number;
    omittedRequestCount: number;
    pendingCommandCount: number;
    omittedPendingCommandCount: number;
    committedCommandCount: number;
    omittedCommittedCommandCount: number;
    measuredDeltaCount: number;
    omittedMeasuredDeltaCount: number;
    bytes: number;
} | null {
    const requestCount = readNonNegativeInteger(value.requestCount);
    const omittedRequestCount = readNonNegativeInteger(value.omittedRequestCount);
    const pendingCommandCount = readNonNegativeInteger(value.pendingCommandCount);
    const omittedPendingCommandCount = readNonNegativeInteger(value.omittedPendingCommandCount);
    const committedCommandCount = readNonNegativeInteger(value.committedCommandCount);
    const omittedCommittedCommandCount = readNonNegativeInteger(value.omittedCommittedCommandCount);
    const measuredDeltaCount = readNonNegativeInteger(value.measuredDeltaCount);
    const omittedMeasuredDeltaCount = readNonNegativeInteger(value.omittedMeasuredDeltaCount);
    const bytes = readNonNegativeInteger(value.bytes);
    if (requestCount === null) {
        return null;
    }
    if (omittedRequestCount === null) {
        return null;
    }
    if (pendingCommandCount === null) {
        return null;
    }
    if (omittedPendingCommandCount === null) {
        return null;
    }
    if (committedCommandCount === null) {
        return null;
    }
    if (omittedCommittedCommandCount === null) {
        return null;
    }
    if (measuredDeltaCount === null) {
        return null;
    }
    if (omittedMeasuredDeltaCount === null) {
        return null;
    }
    if (bytes === null) {
        return null;
    }
    return {
        requestCount,
        omittedRequestCount,
        pendingCommandCount,
        omittedPendingCommandCount,
        committedCommandCount,
        omittedCommittedCommandCount,
        measuredDeltaCount,
        omittedMeasuredDeltaCount,
        bytes,
    };
}

export function readThreadContextEvidence(value: unknown): ThreadContextEvidence | null {
    if (!isRecord(value)) {
        return null;
    }
    if (typeof value.pendingProposal !== 'boolean') {
        return null;
    }
    if (typeof value.lastCommit !== 'boolean') {
        return null;
    }
    const commitStanding = readCommitStanding(value.commitStanding);
    if (commitStanding === undefined) {
        return null;
    }
    const counts = readThreadContextEvidenceCounts(value);
    if (counts === null) {
        return null;
    }
    return {
        requestCount: counts.requestCount,
        omittedRequestCount: counts.omittedRequestCount,
        pendingProposal: value.pendingProposal,
        pendingCommandCount: counts.pendingCommandCount,
        omittedPendingCommandCount: counts.omittedPendingCommandCount,
        lastCommit: value.lastCommit,
        commitStanding,
        committedCommandCount: counts.committedCommandCount,
        omittedCommittedCommandCount: counts.omittedCommittedCommandCount,
        measuredDeltaCount: counts.measuredDeltaCount,
        omittedMeasuredDeltaCount: counts.omittedMeasuredDeltaCount,
        bytes: counts.bytes,
    };
}

/** A thread record is optional; when present, both profiles' records must read, or the evidence is refused whole. */
export function readIncludedThreadEvidence(value: unknown): AgentContextEvidence['included']['thread'] | null {
    if (value === undefined) {
        return undefined;
    }
    if (!isRecord(value)) {
        return null;
    }
    const hosted = readThreadContextEvidence(value.hosted);
    const local = readThreadContextEvidence(value.local);
    return hosted === null || local === null ? null : { hosted, local };
}

function readContextSnapshotLinks(value: unknown): Array<{ id: string; digest: string }> | null {
    return readCollection(value, (candidate) => {
        if (!isRecord(candidate)) {
            return null;
        }
        const id = readString(candidate.id);
        const digest = readString(candidate.digest);
        return id === null || digest === null ? null : { id, digest };
    });
}

function readContextSelectedTrack(value: unknown): { id: string; digest: string } | null | undefined {
    if (value === null) {
        return null;
    }
    if (!isRecord(value)) {
        return undefined;
    }
    const id = readString(value.id);
    const digest = readString(value.digest);
    return id === null || digest === null ? undefined : { id, digest };
}

function readContextTimeSignature(value: unknown): [number, number] | null {
    if (!Array.isArray(value) || value.length !== 2) {
        return null;
    }
    const first: unknown = value[0];
    const second: unknown = value[1];
    if (typeof first !== 'number' || !Number.isFinite(first)) {
        return null;
    }
    if (typeof second !== 'number' || !Number.isFinite(second)) {
        return null;
    }
    return [first, second];
}

type ContextSnapshotReadFields = {
    identity: string | null;
    tempo: unknown;
    timeSignature: [number, number] | null;
    masterGain: unknown;
    masterGainDb: unknown;
    selectedTrack: { id: string; digest: string } | null | undefined;
    selectableTargets: Array<{ id: string; digest: string }> | null;
    automationLanes: Array<{ id: string; digest: string }> | null;
    sections: Array<{ id: string; digest: string }> | null | undefined;
    targetCount: number | null;
    truncated: unknown;
};

type ContextSnapshotValidFields = ContextSnapshotReadFields & {
    identity: string;
    tempo: number;
    timeSignature: [number, number];
    masterGain: number;
    masterGainDb: number | null;
    selectedTrack: { id: string; digest: string } | null;
    selectableTargets: Array<{ id: string; digest: string }>;
    automationLanes: Array<{ id: string; digest: string }>;
    sections: Array<{ id: string; digest: string }> | undefined;
    targetCount: number;
    truncated: boolean;
};

function areContextSnapshotFieldsValid(fields: ContextSnapshotReadFields): fields is ContextSnapshotValidFields {
    const invalid = [
        fields.identity === null,
        typeof fields.tempo !== 'number' || !Number.isFinite(fields.tempo),
        fields.timeSignature === null,
        typeof fields.masterGain !== 'number' || !Number.isFinite(fields.masterGain),
        fields.masterGainDb !== null &&
            (typeof fields.masterGainDb !== 'number' || !Number.isFinite(fields.masterGainDb)),
        fields.selectedTrack === undefined,
        fields.selectableTargets === null,
        fields.automationLanes === null,
        fields.sections === null,
        fields.targetCount === null,
        typeof fields.truncated !== 'boolean',
    ];
    return !invalid.some(Boolean);
}

function readAgentContextSnapshot(rawSnapshot: UnknownRecord): AgentContextProjectSnapshot | null {
    const fields: ContextSnapshotReadFields = {
        identity: readString(rawSnapshot.identity),
        tempo: rawSnapshot.tempo,
        timeSignature: readContextTimeSignature(rawSnapshot.timeSignature),
        masterGain: rawSnapshot.masterGain,
        masterGainDb: rawSnapshot.masterGainDb,
        selectedTrack: readContextSelectedTrack(rawSnapshot.selectedTrack),
        selectableTargets: readContextSnapshotLinks(rawSnapshot.selectableTargets),
        automationLanes: readContextSnapshotLinks(rawSnapshot.automationLanes),
        sections: rawSnapshot.sections === undefined ? undefined : readContextSnapshotLinks(rawSnapshot.sections),
        targetCount: readNonNegativeInteger(rawSnapshot.targetCount),
        truncated: rawSnapshot.truncated,
    };
    if (!areContextSnapshotFieldsValid(fields)) {
        return null;
    }
    const sectionsField: Pick<AgentContextProjectSnapshot, 'sections'> = {};
    if (fields.sections !== undefined) {
        sectionsField.sections = fields.sections;
    }
    const snapshot: AgentContextProjectSnapshot = {
        identity: fields.identity,
        tempo: fields.tempo,
        timeSignature: fields.timeSignature,
        masterGain: fields.masterGain,
        masterGainDb: fields.masterGainDb,
        selectedTrack: fields.selectedTrack,
        selectableTargets: fields.selectableTargets,
        automationLanes: fields.automationLanes,
        ...sectionsField,
        targetCount: fields.targetCount,
        truncated: fields.truncated,
    };
    return snapshot;
}

function readContextValidationFailures(
    value: unknown
): AgentContextEvidence['included']['validationFailures'] | undefined {
    if (!isRecord(value)) {
        return undefined;
    }
    const total = readNonNegativeInteger(value.total);
    const retained = readNonNegativeInteger(value.retained);
    const omitted = readNonNegativeInteger(value.omitted);
    if (total === null || retained === null || omitted === null) {
        return undefined;
    }
    if (total !== retained + omitted) {
        return undefined;
    }
    return { total, retained, omitted };
}

function readContextGrants(value: unknown): AgentContextEvidence['grants'] | undefined {
    if (value === null) {
        return null;
    }
    if (!isRecord(value)) {
        return undefined;
    }
    const allowedOperationPrefixes = readStringArray(value.allowedOperationPrefixes);
    const flags = [
        'create',
        'delete',
        'routing',
        'tempo',
        'master',
        'file',
        'audioUpload',
        'remoteGeneration',
        'autoCommit',
    ] as const;
    if (allowedOperationPrefixes === null || !flags.every((flag) => typeof value[flag] === 'boolean')) {
        return undefined;
    }
    return {
        allowedOperationPrefixes,
        ...Object.fromEntries(flags.map((flag) => [flag, value[flag]])),
    } as AgentContextEvidence['grants'];
}

function readContextBudgets(value: unknown): AgentContextEvidence['budgets'] | undefined {
    if (value === null) {
        return null;
    }
    if (!isRecord(value)) {
        return undefined;
    }
    const limits = readNumberRecord(value.limits);
    const consumed = readNumberRecord(value.consumed);
    if (limits === null) {
        return undefined;
    }
    if (consumed === null) {
        return undefined;
    }
    return { limits, consumed };
}

type AgentContextEvidenceFields = {
    revision: string | null | undefined;
    trackId: string | null | undefined;
    clipId: string | null | undefined;
    clipIds: string[] | null;
    deltaBaseRevision: string | null | undefined;
    deltaCurrentRevision: string | null | undefined;
    deltaMode: unknown;
    receiptCount: number | null;
    capabilitySchemaCount: number | null;
    validationFailures: AgentContextEvidence['included']['validationFailures'] | undefined;
    measurementCount: number | null;
    trackCount: number | null;
    snapshot: AgentContextProjectSnapshot | null;
    grants: AgentContextEvidence['grants'] | undefined;
    budgets: AgentContextEvidence['budgets'] | undefined;
    thread: AgentContextEvidence['included']['thread'] | null;
};

type AgentContextEvidenceValidFields = {
    revision: string | null;
    trackId: string | null;
    clipId: string | null;
    clipIds: string[];
    deltaBaseRevision: string | null;
    deltaCurrentRevision: string | null;
    deltaMode: 'full' | 'delta';
    receiptCount: number;
    capabilitySchemaCount: number;
    validationFailures: AgentContextEvidence['included']['validationFailures'];
    measurementCount: number;
    trackCount: number;
    snapshot: AgentContextProjectSnapshot;
    grants: AgentContextEvidence['grants'];
    budgets: AgentContextEvidence['budgets'];
    thread: AgentContextEvidence['included']['thread'];
};

function areAgentContextEvidenceFieldsValid(
    fields: AgentContextEvidenceFields
): fields is AgentContextEvidenceFields & AgentContextEvidenceValidFields {
    const invalid = [
        fields.revision === undefined,
        fields.trackId === undefined,
        fields.clipId === undefined,
        fields.clipIds === null,
        fields.deltaBaseRevision === undefined,
        fields.deltaCurrentRevision === undefined,
        fields.deltaMode !== 'full' && fields.deltaMode !== 'delta',
        fields.receiptCount === null,
        fields.capabilitySchemaCount === null,
        fields.validationFailures === undefined,
        fields.measurementCount === null,
        fields.trackCount === null,
        fields.snapshot === null,
        fields.grants === undefined,
        fields.budgets === undefined,
        fields.thread === null,
    ];
    return !invalid.some(Boolean);
}

export function readAgentContextEvidence(value: unknown): AgentContextEvidence | null {
    if (value === null) {
        return null;
    }
    if (!isRecord(value)) {
        return null;
    }
    if (value.schemaVersion !== AGENT_CONTEXT_SCHEMA_VERSION) {
        return null;
    }
    if (!isRecord(value.selection)) {
        return null;
    }
    if (!isRecord(value.included)) {
        return null;
    }
    if (!isRecord(value.delta)) {
        return null;
    }
    if (!isRecord(value.snapshot)) {
        return null;
    }
    const included = value.included;
    const fields: AgentContextEvidenceFields = {
        revision: readNullableString(value.revision),
        trackId: readNullableString(value.selection.trackId),
        clipId: readNullableString(value.selection.clipId),
        clipIds: readStringArray(value.selection.clipIds),
        deltaBaseRevision: readNullableString(value.delta.baseRevision),
        deltaCurrentRevision: readNullableString(value.delta.currentRevision),
        deltaMode: value.delta.mode,
        receiptCount: readNonNegativeInteger(included.receiptCount),
        capabilitySchemaCount: readNonNegativeInteger(included.capabilitySchemaCount),
        validationFailures: readContextValidationFailures(included.validationFailures),
        measurementCount: readNonNegativeInteger(included.measurementCount),
        trackCount: readNonNegativeInteger(included.trackCount),
        snapshot: readAgentContextSnapshot(value.snapshot),
        grants: readContextGrants(value.grants),
        budgets: readContextBudgets(value.budgets),
        thread: readIncludedThreadEvidence(included.thread),
    };
    if (!areAgentContextEvidenceFieldsValid(fields)) {
        return null;
    }
    const includedEvidence: AgentContextEvidence['included'] = {
        receiptCount: fields.receiptCount,
        capabilitySchemaCount: fields.capabilitySchemaCount,
        validationFailures: fields.validationFailures,
        measurementCount: fields.measurementCount,
        trackCount: fields.trackCount,
    };
    if (fields.thread !== undefined) {
        includedEvidence.thread = fields.thread;
    }
    return {
        schemaVersion: AGENT_CONTEXT_SCHEMA_VERSION,
        revision: fields.revision,
        selection: { trackId: fields.trackId, clipId: fields.clipId, clipIds: fields.clipIds },
        grants: fields.grants,
        budgets: fields.budgets,
        included: includedEvidence,
        snapshot: fields.snapshot,
        delta: {
            mode: fields.deltaMode,
            baseRevision: fields.deltaBaseRevision,
            currentRevision: fields.deltaCurrentRevision,
        },
    };
}
