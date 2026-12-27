import { AGENT_RUN_MAX_TEXT_LENGTH, AGENT_RUN_SCHEMA_VERSION } from '../../models/AgentRun';
import { MAX_COLLECTION_LENGTH } from '../../models/AgentRunPlanBounds';

import type { AgentRunPendingEffectContinuation, AgentRunState } from '../../models/AgentRun';

export const MAX_PENDING_EFFECT_RECOVERIES = 256;

export const MAX_PREPARED_STEM_IMPORT_RECOVERIES = 256;

export const MAX_TEXT_LENGTH = AGENT_RUN_MAX_TEXT_LENGTH;

export const MAX_SERIALIZED_BATCH_LENGTH = 1024 * 1024;

export type UnknownRecord = Record<string, unknown>;

export function createEmptyAgentRunState(): AgentRunState {
    return { schemaVersion: AGENT_RUN_SCHEMA_VERSION, runs: [] };
}

export function isRecord(value: unknown): value is UnknownRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readString(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 && value.length <= MAX_TEXT_LENGTH ? value : null;
}

// Text a purge blanks in place reads back empty: the record it belongs to keeps the receipts and
// committed work that outlive its content, so rejecting the empty value would drop that history.
export function readBlankableText(value: unknown): string | null {
    return typeof value === 'string' && value.length <= MAX_TEXT_LENGTH ? value : null;
}

export function readNullableString(value: unknown): string | null | undefined {
    if (value === null) {
        return null;
    }
    const parsed = readString(value);
    return parsed ?? undefined;
}

export function readTimestamp(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function readNullableTimestamp(value: unknown): number | null | undefined {
    if (value === null) {
        return null;
    }
    const parsed = readTimestamp(value);
    return parsed ?? undefined;
}

export function readNonNegativeInteger(value: unknown): number | null {
    return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null;
}

export function readStringArray(value: unknown): string[] | null {
    if (!Array.isArray(value) || value.length > MAX_COLLECTION_LENGTH) {
        return null;
    }
    const result: string[] = [];
    for (const item of value) {
        const parsed = readString(item);
        if (parsed === null) {
            return null;
        }
        result.push(parsed);
    }
    return result;
}

export function readNumberRecord(value: unknown): Record<string, number> | null {
    if (!isRecord(value) || Object.keys(value).length > MAX_COLLECTION_LENGTH) {
        return null;
    }
    const result: Record<string, number> = {};
    for (const [key, candidate] of Object.entries(value)) {
        const parsedKey = readString(key);
        if (parsedKey === null || typeof candidate !== 'number' || !Number.isFinite(candidate) || candidate < 0) {
            return null;
        }
        result[parsedKey] = candidate;
    }
    return result;
}

function readRange(value: unknown, allowPointRange: boolean): { startBeat: number; endBeat: number } | null {
    if (!isRecord(value)) {
        return null;
    }
    if (typeof value.startBeat !== 'number' || !Number.isFinite(value.startBeat) || value.startBeat < 0) {
        return null;
    }
    if (typeof value.endBeat !== 'number' || !Number.isFinite(value.endBeat)) {
        return null;
    }
    if (allowPointRange ? value.endBeat < value.startBeat : value.endBeat <= value.startBeat) {
        return null;
    }
    return { startBeat: value.startBeat, endBeat: value.endBeat };
}

export function readRanges(
    value: unknown,
    allowPointRange = false
): Array<{ startBeat: number; endBeat: number }> | null {
    if (!Array.isArray(value) || value.length > MAX_COLLECTION_LENGTH) {
        return null;
    }
    const ranges: Array<{ startBeat: number; endBeat: number }> = [];
    for (const candidate of value) {
        const range = readRange(candidate, allowPointRange);
        if (range === null) {
            return null;
        }
        ranges.push(range);
    }
    return ranges;
}

type AgentRunBatchAuthority = AgentRunPendingEffectContinuation['authority'];

function readBoolean(value: unknown): boolean | null {
    return typeof value === 'boolean' ? value : null;
}

function readAuthorityScope(value: UnknownRecord): AgentRunBatchAuthority['scope'] | null {
    const targetIds = readStringArray(value.targetIds);
    const targetRanges = readRanges(value.targetRanges, true);
    const protectedTargetIds = readStringArray(value.protectedTargetIds);
    const protectedRanges = readRanges(value.protectedRanges);
    if (targetIds === null) {
        return null;
    }
    if (targetRanges === null) {
        return null;
    }
    if (protectedTargetIds === null) {
        return null;
    }
    if (protectedRanges === null) {
        return null;
    }
    return { targetIds, targetRanges, protectedTargetIds, protectedRanges };
}

function readAuthorityGrants(value: UnknownRecord): AgentRunBatchAuthority['grants'] | null {
    const allowedOperationPrefixes = readStringArray(value.allowedOperationPrefixes);
    const create = readBoolean(value.create);
    const deleteGrant = readBoolean(value.delete);
    const routing = readBoolean(value.routing);
    const tempo = readBoolean(value.tempo);
    const master = readBoolean(value.master);
    const file = readBoolean(value.file);
    const audioUpload = readBoolean(value.audioUpload);
    const remoteGeneration = readBoolean(value.remoteGeneration);
    const autoCommit = readBoolean(value.autoCommit);
    if (allowedOperationPrefixes === null) {
        return null;
    }
    if (create === null) {
        return null;
    }
    if (deleteGrant === null) {
        return null;
    }
    if (routing === null) {
        return null;
    }
    if (tempo === null) {
        return null;
    }
    if (master === null) {
        return null;
    }
    if (file === null) {
        return null;
    }
    if (audioUpload === null) {
        return null;
    }
    if (remoteGeneration === null) {
        return null;
    }
    if (autoCommit === null) {
        return null;
    }
    return {
        allowedOperationPrefixes,
        create,
        delete: deleteGrant,
        routing,
        tempo,
        master,
        file,
        audioUpload,
        remoteGeneration,
        autoCommit,
    };
}

function readAuthorityBudgets(value: UnknownRecord): AgentRunBatchAuthority['budgets'] | null {
    const maxCommands = readNonNegativeInteger(value.maxCommands);
    const maxCreatedTracks = readNonNegativeInteger(value.maxCreatedTracks);
    const maxDeletedObjects = readNonNegativeInteger(value.maxDeletedObjects);
    const maxAffectedTracks = readNonNegativeInteger(value.maxAffectedTracks);
    const maxAffectedClips = readNonNegativeInteger(value.maxAffectedClips);
    const maxAutomationPoints = readNonNegativeInteger(value.maxAutomationPoints);
    const maxImportedAssets = readNonNegativeInteger(value.maxImportedAssets);
    const maxRenderJobs = readNonNegativeInteger(value.maxRenderJobs);
    if (maxCommands === null) {
        return null;
    }
    if (maxCreatedTracks === null) {
        return null;
    }
    if (maxDeletedObjects === null) {
        return null;
    }
    if (maxAffectedTracks === null) {
        return null;
    }
    if (maxAffectedClips === null) {
        return null;
    }
    if (maxAutomationPoints === null) {
        return null;
    }
    if (maxImportedAssets === null) {
        return null;
    }
    if (maxRenderJobs === null) {
        return null;
    }
    return {
        maxCommands,
        maxCreatedTracks,
        maxDeletedObjects,
        maxAffectedTracks,
        maxAffectedClips,
        maxAutomationPoints,
        maxImportedAssets,
        maxRenderJobs,
    };
}

export function readCommandBatchAuthority(value: unknown): AgentRunBatchAuthority | null {
    if (!isRecord(value) || !isRecord(value.scope) || !isRecord(value.grants) || !isRecord(value.budgets)) {
        return null;
    }
    const projectId = readString(value.projectId);
    const baseRevision = readString(value.baseRevision);
    const scope = readAuthorityScope(value.scope);
    const grants = readAuthorityGrants(value.grants);
    const budgets = readAuthorityBudgets(value.budgets);
    if (projectId === null) {
        return null;
    }
    if (baseRevision === null) {
        return null;
    }
    if (scope === null) {
        return null;
    }
    if (grants === null) {
        return null;
    }
    if (budgets === null) {
        return null;
    }
    return { projectId, baseRevision, scope, grants, budgets };
}

export function readCollection<TItem>(
    value: unknown,
    readItem: (candidate: unknown) => TItem | null,
    maxLength: number = MAX_COLLECTION_LENGTH
): TItem[] | null {
    if (!Array.isArray(value) || value.length > maxLength) {
        return null;
    }
    const result: TItem[] = [];
    for (const candidate of value) {
        const item = readItem(candidate);
        if (item === null) {
            return null;
        }
        result.push(item);
    }
    return result;
}
