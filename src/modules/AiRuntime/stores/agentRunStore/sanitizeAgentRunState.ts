import { deepFreeze } from '#/utils/deepFreeze';

import { AGENT_RUN_RETENTION_POLICY } from '../../models/AgentRetentionPolicy';
import { AGENT_RUN_SCHEMA_VERSION } from '../../models/AgentRun';
import { hasSamePreparedStemImportRecovery } from '../../validators/hasSamePreparedStemImportRecovery';

import { readAgentRun } from './readAgentRun';
import { readPendingEffectRecovery } from './readAgentRunRecords';
import { preparedStemImportRecoveryIdentity, readPreparedStemImportRecoveryCapsule } from './readAgentRunSaga';
import {
    createEmptyAgentRunState,
    isRecord,
    MAX_PENDING_EFFECT_RECOVERIES,
    MAX_PREPARED_STEM_IMPORT_RECOVERIES,
    readCollection,
} from './readPrimitives';

import type {
    AgentRun,
    AgentRunPendingEffectRecovery,
    AgentRunPreparedStemImportRecoveryCapsule,
    AgentRunState,
} from '../../models/AgentRun';

/**
 * Runs this store has admitted: each one the sanitizer's own reading of a candidate, cloned so it
 * shares nothing with the caller's object and frozen so no reader can change it. Readers share
 * these objects, so a run the store already holds is read again only when a writer replaces it.
 */
const admittedAgentRuns = new WeakSet<object>();

export function isAdmittedAgentRun(value: unknown): value is AgentRun {
    return isRecord(value) && admittedAgentRuns.has(value);
}

export function readAdmittedAgentRun(candidate: unknown): AgentRun | null {
    if (isAdmittedAgentRun(candidate)) {
        return candidate;
    }
    const run = readAgentRun(candidate);
    if (run === null) {
        return null;
    }
    const admitted = deepFreeze(structuredClone(run));
    admittedAgentRuns.add(admitted);
    return admitted;
}

function collectAdmittedRuns(candidates: unknown[]): AgentRun[] {
    const runs: AgentRun[] = [];
    const seenRunIds = new Set<string>();
    for (const candidate of candidates.slice(-AGENT_RUN_RETENTION_POLICY.maxCount)) {
        const run = readAdmittedAgentRun(candidate);
        if (run === null || seenRunIds.has(run.runId)) {
            continue;
        }
        seenRunIds.add(run.runId);
        runs.push(run);
    }
    return runs;
}

function readExplicitPendingEffectRecoveries(value: unknown): AgentRunPendingEffectRecovery[] | null {
    if (value === undefined) {
        return [];
    }
    const recoveries = readCollection(value, readPendingEffectRecovery);
    if (recoveries === null) {
        return null;
    }
    if (recoveries.length > MAX_PENDING_EFFECT_RECOVERIES) {
        return null;
    }
    return recoveries;
}

function buildPendingEffectRecoveryLedger(value: unknown, runs: AgentRun[]): AgentRunPendingEffectRecovery[] | null {
    const explicitRecoveries = readExplicitPendingEffectRecoveries(value);
    if (explicitRecoveries === null) {
        return null;
    }
    const recoveryById = new Map<string, AgentRunPendingEffectRecovery>();
    for (const recovery of explicitRecoveries) {
        const id = `${recovery.runId}\u0000${recovery.batchId}`;
        if (recoveryById.has(id)) {
            return null;
        }
        recoveryById.set(id, recovery);
    }
    for (const run of runs) {
        for (const continuation of run.pendingEffectContinuations) {
            const id = `${run.runId}\u0000${continuation.batchId}`;
            if (!recoveryById.has(id)) {
                recoveryById.set(id, {
                    ...structuredClone(continuation),
                    runId: run.runId,
                    checkpoint: 'durable',
                });
            }
        }
    }
    const ledger = [...recoveryById.values()];
    if (ledger.length > MAX_PENDING_EFFECT_RECOVERIES) {
        return null;
    }
    return ledger;
}

function readExplicitPreparedStemRecoveries(value: unknown): AgentRunPreparedStemImportRecoveryCapsule[] | null {
    if (value === undefined) {
        return [];
    }
    const recoveries = readCollection(value, readPreparedStemImportRecoveryCapsule);
    if (recoveries === null) {
        return null;
    }
    if (recoveries.length > MAX_PREPARED_STEM_IMPORT_RECOVERIES) {
        return null;
    }
    return recoveries;
}

type PreparedStemRecoveryIndex = {
    byId: Map<string, AgentRunPreparedStemImportRecoveryCapsule>;
    byResourceId: Map<string, string>;
};

function indexExplicitPreparedStemRecoveries(
    recoveries: AgentRunPreparedStemImportRecoveryCapsule[]
): PreparedStemRecoveryIndex | null {
    const byId = new Map<string, AgentRunPreparedStemImportRecoveryCapsule>();
    const byResourceId = new Map<string, string>();
    for (const recovery of recoveries) {
        const id = preparedStemImportRecoveryIdentity(recovery.runId, recovery.batchId);
        if (byId.has(id)) {
            return null;
        }
        for (const resource of recovery.resources) {
            if (byResourceId.has(resource.audioBufferId)) {
                return null;
            }
            byResourceId.set(resource.audioBufferId, id);
        }
        byId.set(id, recovery);
    }
    return { byId, byResourceId };
}

function addPreparedStemRecoveriesFromRun(run: AgentRun, index: PreparedStemRecoveryIndex): boolean {
    const runRecoveryIds = new Set<string>();
    for (const recovery of run.preparedStemImports) {
        const id = preparedStemImportRecoveryIdentity(run.runId, recovery.batchId);
        const explicitRecovery = index.byId.get(id);
        if (explicitRecovery && !hasSamePreparedStemImportRecovery(explicitRecovery, recovery)) {
            return false;
        }
        if (!explicitRecovery) {
            for (const resource of recovery.resources) {
                const existingOwner = index.byResourceId.get(resource.audioBufferId);
                if (existingOwner && existingOwner !== id) {
                    return false;
                }
                index.byResourceId.set(resource.audioBufferId, id);
            }
            index.byId.set(id, {
                ...structuredClone(recovery),
                runId: run.runId,
                status: 'pending',
                lastError: null,
                manualRepairRequiredAt: null,
            });
        }
        runRecoveryIds.add(id);
    }
    return ![...index.byId.keys()].some((id) => id.startsWith(`${run.runId}\u0000`) && !runRecoveryIds.has(id));
}

function buildPreparedStemRecoveryLedger(
    value: unknown,
    runs: AgentRun[]
): AgentRunPreparedStemImportRecoveryCapsule[] | null {
    const explicitRecoveries = readExplicitPreparedStemRecoveries(value);
    if (explicitRecoveries === null) {
        return null;
    }
    const index = indexExplicitPreparedStemRecoveries(explicitRecoveries);
    if (index === null) {
        return null;
    }
    for (const run of runs) {
        if (!addPreparedStemRecoveriesFromRun(run, index)) {
            return null;
        }
    }
    const ledger = [...index.byId.values()];
    if (ledger.length > MAX_PREPARED_STEM_IMPORT_RECOVERIES) {
        return null;
    }
    return ledger;
}

export function sanitizeAgentRunState(value: unknown): AgentRunState {
    if (!isRecord(value)) {
        return createEmptyAgentRunState();
    }
    if (value.schemaVersion !== AGENT_RUN_SCHEMA_VERSION) {
        return createEmptyAgentRunState();
    }
    if (!Array.isArray(value.runs)) {
        return createEmptyAgentRunState();
    }
    const runs = collectAdmittedRuns(value.runs);
    const pendingEffectRecoveryLedger = buildPendingEffectRecoveryLedger(value.pendingEffectRecoveryLedger, runs);
    if (pendingEffectRecoveryLedger === null) {
        return createEmptyAgentRunState();
    }
    const preparedStemImportRecoveryLedger = buildPreparedStemRecoveryLedger(
        value.preparedStemImportRecoveryLedger,
        runs
    );
    if (preparedStemImportRecoveryLedger === null) {
        return createEmptyAgentRunState();
    }
    const state: AgentRunState = { schemaVersion: AGENT_RUN_SCHEMA_VERSION, runs };
    if (pendingEffectRecoveryLedger.length > 0) {
        state.pendingEffectRecoveryLedger = pendingEffectRecoveryLedger;
    }
    if (preparedStemImportRecoveryLedger.length > 0) {
        state.preparedStemImportRecoveryLedger = preparedStemImportRecoveryLedger;
    }
    return state;
}
