import { AGENT_CONTEXT_SCHEMA_VERSION } from '../../models/AgentContext';

import {
    isRecord,
    readCollection,
    readNonNegativeInteger,
    readNullableString,
    readNumberRecord,
    readString,
    readStringArray,
} from './readPrimitives';
import {
    isThreadCommitStanding,
    readCommitStanding,
    readIncludedThreadEvidence,
    readThreadContextEvidence,
} from './readThreadContextEvidence';

import type { AgentContextEvidence, AgentContextProjectSnapshot } from '../../models/AgentContext';
import type { UnknownRecord } from './readPrimitives';

export { readApplicationToolReceipt, readApplicationToolReceiptFields } from './readApplicationToolReceipt';
export {
    isThreadCommitStanding,
    readCommitStanding,
    readIncludedThreadEvidence,
    readThreadContextEvidence,
};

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
