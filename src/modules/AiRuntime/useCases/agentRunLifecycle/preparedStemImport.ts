import { persistAgentRunState, readAgentRunState } from '../../stores/agentRunStore';
import { hasSamePreparedStemImportRecovery } from '../../validators/hasSamePreparedStemImportRecovery';
import { normalizeAgentFailure } from '../agentErrorAndSaga';
import { requireAdmittedAgentRun } from '../requireAdmittedAgentRun';

import { runFoundationFunctions } from './runFoundation';

import type {
    AgentRun,
    AgentRunPreparedStemImportRecovery,
    AgentRunPreparedStemImportRecoveryCapsule,
} from '../../models/AgentRun';

const {
    getPreparedStemImportRecoveryLedger,
    isPreparedStemImportRecovery,
    updateAgentRun,
    withPreparedStemImportRecoveryLedger,
} = runFoundationFunctions;

function registerAgentRunTemporaryAsset(input: {
    runId: string;
    assetId: string;
    kind: 'render' | 'analysis' | 'import' | 'other';
    cleanupOwner: string;
    createdAt?: number;
}): AgentRun {
    const createdAt = input.createdAt ?? Date.now();
    return updateAgentRun(input.runId, createdAt, (run) => ({
        ...run,
        temporaryAssets: [
            ...run.temporaryAssets.filter((asset) => asset.assetId !== input.assetId),
            {
                assetId: input.assetId,
                kind: input.kind,
                cleanupOwner: input.cleanupOwner,
                status: 'live',
                createdAt,
            },
        ],
    }));
}

function withRecordedPreparedStemRecoveryRun(
    run: AgentRun,
    recovery: AgentRunPreparedStemImportRecovery,
    recordedAt: number
): AgentRun {
    const resourceIds = new Set(recovery.resources.map((resource) => resource.audioBufferId));
    const otherRecoveryResourceIds = new Set(
        run.preparedStemImports
            .filter((candidate) => candidate.batchId !== recovery.batchId)
            .flatMap((candidate) => candidate.resources.map((resource) => resource.audioBufferId))
    );
    if (
        resourceIds.size !== recovery.resources.length ||
        recovery.resources.some((resource) => otherRecoveryResourceIds.has(resource.audioBufferId)) ||
        recovery.resources.some(
            (resource) =>
                !run.temporaryAssets.some(
                    (asset) =>
                        asset.assetId === resource.audioBufferId &&
                        asset.kind === 'import' &&
                        asset.cleanupOwner === 'stem-import-preparation' &&
                        asset.status !== 'released'
                )
        )
    ) {
        throw new Error(`Prepared stem recovery does not match live run assets: ${recovery.batchId}`);
    }
    return {
        ...run,
        updatedAt: recordedAt,
        preparedStemImports: [
            ...run.preparedStemImports.filter((candidate) => candidate.batchId !== recovery.batchId),
            recovery,
        ],
    };
}

function isUnknownPreparedStemRecoveryRun(
    index: number,
    existingRecovery: AgentRunPreparedStemImportRecoveryCapsule | undefined,
    recovery: AgentRunPreparedStemImportRecovery
): boolean {
    if (index >= 0) {
        return false;
    }
    if (!existingRecovery) {
        return true;
    }
    return !hasSamePreparedStemImportRecovery(existingRecovery, recovery);
}

function preparedStemRecoveryLedgerEntry(
    recovery: AgentRunPreparedStemImportRecovery,
    runId: string,
    existingRecovery: AgentRunPreparedStemImportRecoveryCapsule | undefined
): AgentRunPreparedStemImportRecoveryCapsule {
    const entry: AgentRunPreparedStemImportRecoveryCapsule = {
        ...structuredClone(recovery),
        runId,
        status: 'pending',
        lastError: null,
        manualRepairRequiredAt: null,
    };
    if (existingRecovery) {
        entry.status = existingRecovery.status;
        entry.lastError = existingRecovery.lastError;
        entry.manualRepairRequiredAt = existingRecovery.manualRepairRequiredAt;
    }
    return entry;
}

function recordAgentRunPreparedStemImportRecovery(input: {
    runId: string;
    recovery: AgentRunPreparedStemImportRecovery;
    recordedAt?: number;
}): AgentRun | null {
    const recordedAt = input.recordedAt ?? Date.now();
    const state = readAgentRunState();
    const recovery = structuredClone(input.recovery);
    const existingRecovery = getPreparedStemImportRecoveryLedger(state).find((candidate) =>
        isPreparedStemImportRecovery(candidate, { runId: input.runId, batchId: recovery.batchId })
    );
    const index = state.runs.findIndex((run) => run.runId === input.runId);
    if (isUnknownPreparedStemRecoveryRun(index, existingRecovery, recovery)) {
        throw new Error(`Unknown agent run prepared-stem recovery: ${input.runId}:${input.recovery.batchId}`);
    }
    let nextRun: AgentRun | null = null;
    if (index >= 0) {
        const currentRun = state.runs[index];
        if (currentRun !== undefined) {
            nextRun = withRecordedPreparedStemRecoveryRun(currentRun, recovery, recordedAt);
        }
    }
    const preparedStemImportRecoveryLedger = [
        ...getPreparedStemImportRecoveryLedger(state).filter(
            (candidate) => !isPreparedStemImportRecovery(candidate, { runId: input.runId, batchId: recovery.batchId })
        ),
        preparedStemRecoveryLedgerEntry(recovery, input.runId, existingRecovery),
    ];
    const runs = [...state.runs];
    if (nextRun) {
        runs[index] = requireAdmittedAgentRun(nextRun);
    }
    persistAgentRunState(
        withPreparedStemImportRecoveryLedger({ ...state, runs }, preparedStemImportRecoveryLedger),
        recordedAt
    );
    if (nextRun === null) {
        return null;
    }
    return structuredClone(nextRun);
}

function forgetAgentRunPreparedStemImportRecovery(input: { runId: string; batchId: string }): AgentRun | null {
    const forgottenAt = Date.now();
    const state = readAgentRunState();
    const preparedStemImportRecoveryLedger = getPreparedStemImportRecoveryLedger(state).filter(
        (candidate) => !isPreparedStemImportRecovery(candidate, input)
    );
    const index = state.runs.findIndex((run) => run.runId === input.runId);
    const current = state.runs[index];
    if (current === undefined) {
        if (preparedStemImportRecoveryLedger.length === getPreparedStemImportRecoveryLedger(state).length) {
            return null;
        }
        persistAgentRunState(
            withPreparedStemImportRecoveryLedger(state, preparedStemImportRecoveryLedger),
            forgottenAt
        );
        return null;
    }
    const next = {
        ...current,
        updatedAt: forgottenAt,
        preparedStemImports: current.preparedStemImports.filter((recovery) => recovery.batchId !== input.batchId),
    } satisfies AgentRun;
    const runs = [...state.runs];
    runs[index] = requireAdmittedAgentRun(next);
    persistAgentRunState(
        withPreparedStemImportRecoveryLedger({ ...state, runs }, preparedStemImportRecoveryLedger),
        forgottenAt
    );
    return structuredClone(next);
}

function getAgentRunPreparedStemImportRecovery(input: {
    runId: string;
    batchId: string;
}): AgentRunPreparedStemImportRecoveryCapsule | null {
    const recovery = getPreparedStemImportRecoveryLedger(readAgentRunState()).find((candidate) =>
        isPreparedStemImportRecovery(candidate, input)
    );
    return recovery ? structuredClone(recovery) : null;
}

function requireAgentRunPreparedStemManualRepair(input: {
    runId: string;
    assetIds: string[];
    batchIds: string[];
    reason?: string;
    requiredAt?: number;
}): AgentRun | null {
    const requiredAt = input.requiredAt ?? Date.now();
    const reason =
        input.reason ??
        'Prepared stem cleanup identity is unavailable. Keep the staged media retained and inspect it manually.';
    const state = readAgentRunState();
    const matchingBatchIds = new Set(input.batchIds);
    const preparedStemImportRecoveryLedger = getPreparedStemImportRecoveryLedger(state).map((recovery) => {
        if (recovery.runId !== input.runId || !matchingBatchIds.has(recovery.batchId)) {
            return recovery;
        }
        return {
            ...recovery,
            status: 'manual-repair' as const,
            lastError: reason,
            manualRepairRequiredAt: requiredAt,
        };
    });
    const index = state.runs.findIndex((run) => run.runId === input.runId);
    const run = state.runs[index];
    if (run === undefined) {
        if (
            input.batchIds.length === 0 ||
            preparedStemImportRecoveryLedger.every(
                (recovery) => recovery.runId !== input.runId || !matchingBatchIds.has(recovery.batchId)
            )
        ) {
            throw new Error(`Unknown agent run prepared-stem recovery: ${input.runId}`);
        }
        persistAgentRunState(withPreparedStemImportRecoveryLedger(state, preparedStemImportRecoveryLedger), requiredAt);
        return null;
    }
    let next: AgentRun;
    if (run.errors.some((error) => error.code === 'prepared-stem-recovery-metadata-missing')) {
        next = { ...run, updatedAt: requiredAt };
    } else {
        next = {
            ...run,
            updatedAt: requiredAt,
            errors: [
                ...run.errors,
                {
                    ...normalizeAgentFailure({
                        category: 'asset',
                        source: 'restart-recovery',
                        occurredAt: requiredAt,
                        related: { workIds: input.batchIds, artifactIds: input.assetIds },
                        retry: 'never',
                        compensation: 'manual-repair',
                        knownDomain: true,
                    }),
                    code: 'prepared-stem-recovery-metadata-missing',
                },
            ],
            manualResume: {
                required: true,
                reason,
                workIds: [...new Set([...run.manualResume.workIds, ...input.batchIds])],
                requiredAt,
            },
        };
    }
    const runs = [...state.runs];
    runs[index] = requireAdmittedAgentRun(next);
    persistAgentRunState(
        withPreparedStemImportRecoveryLedger({ ...state, runs }, preparedStemImportRecoveryLedger),
        requiredAt
    );
    return structuredClone(next);
}

function releaseAgentRunTemporaryAsset(input: {
    runId: string;
    assetId: string;
    cleanupOwner: string;
    releasedAt?: number;
}): AgentRun {
    const releasedAt = input.releasedAt ?? Date.now();
    return updateAgentRun(input.runId, releasedAt, (run) => {
        const asset = run.temporaryAssets.find((candidate) => candidate.assetId === input.assetId);
        if (!asset) {
            throw new Error(`Unknown temporary asset: ${input.assetId}`);
        }
        if (asset.cleanupOwner !== input.cleanupOwner) {
            throw new Error(`Temporary asset cleanup owner changed: ${input.assetId}`);
        }
        if (asset.status === 'released') {
            return run;
        }
        if (asset.status !== 'cleanup-pending') {
            throw new Error(`Temporary asset is not pending cleanup: ${input.assetId}`);
        }
        return {
            ...run,
            temporaryAssets: run.temporaryAssets.map((candidate) =>
                candidate.assetId === input.assetId ? { ...candidate, status: 'released' } : candidate
            ),
        };
    });
}

function prepareAgentRunTemporaryAssetCleanup(input: {
    runId: string;
    assetId: string;
    cleanupOwner: string;
    preparedAt?: number;
}): AgentRun {
    return updateAgentRun(input.runId, input.preparedAt ?? Date.now(), (run) => {
        const asset = run.temporaryAssets.find((candidate) => candidate.assetId === input.assetId);
        if (!asset) {
            throw new Error(`Unknown temporary asset: ${input.assetId}`);
        }
        if (asset.cleanupOwner !== input.cleanupOwner) {
            throw new Error(`Temporary asset cleanup owner changed: ${input.assetId}`);
        }
        if (asset.status === 'released') {
            return run;
        }
        return {
            ...run,
            temporaryAssets: run.temporaryAssets.map((candidate) =>
                candidate.assetId === input.assetId ? { ...candidate, status: 'cleanup-pending' } : candidate
            ),
        };
    });
}

function forgetAgentRunTemporaryAsset(input: { runId: string; assetId: string; cleanupOwner: string }): AgentRun {
    return updateAgentRun(input.runId, Date.now(), (run) => {
        const asset = run.temporaryAssets.find((candidate) => candidate.assetId === input.assetId);
        if (!asset || asset.cleanupOwner !== input.cleanupOwner) {
            throw new Error(`Temporary asset cannot be forgotten: ${input.assetId}`);
        }
        return {
            ...run,
            temporaryAssets: run.temporaryAssets.filter((candidate) => candidate.assetId !== input.assetId),
        };
    });
}

function transferAgentRunPreparedStemImportResources(input: {
    runId: string;
    assets: readonly { assetId: string; cleanupOwner: string }[];
    recoveryBatchIds: readonly string[];
}): AgentRun {
    const assetKeys = new Set(input.assets.map((asset) => `${asset.assetId}\u0000${asset.cleanupOwner}`));
    if (assetKeys.size !== input.assets.length) {
        throw new Error(`Agent temporary assets contain duplicate cleanup identities: ${input.runId}`);
    }
    const recoveryBatchIds = new Set(input.recoveryBatchIds);
    if (recoveryBatchIds.size !== input.recoveryBatchIds.length) {
        throw new Error(`Agent prepared stem recoveries contain duplicate batch identities: ${input.runId}`);
    }
    const transferredAt = Date.now();
    const state = readAgentRunState();
    const index = state.runs.findIndex((run) => run.runId === input.runId);
    const run = state.runs[index];
    if (run === undefined) {
        throw new Error(`Unknown agent run: ${input.runId}`);
    }
    const assetsStillPresent = input.assets.some((asset) =>
        run.temporaryAssets.some(
            (candidate) => candidate.assetId === asset.assetId && candidate.cleanupOwner === asset.cleanupOwner
        )
    );
    const recoveriesStillPresent =
        run.preparedStemImports.some((recovery) => recoveryBatchIds.has(recovery.batchId)) ||
        getPreparedStemImportRecoveryLedger(state).some(
            (recovery) => recovery.runId === input.runId && recoveryBatchIds.has(recovery.batchId)
        );
    if (!assetsStillPresent && !recoveriesStillPresent) {
        // `trySet` keeps a rejected state live. Persisting that exact snapshot
        // retries the transfer without detaching its still-registered cleanup owners.
        persistAgentRunState(state, transferredAt);
        return structuredClone(run);
    }
    for (const asset of input.assets) {
        const current = run.temporaryAssets.find((candidate) => candidate.assetId === asset.assetId);
        if (!current || current.cleanupOwner !== asset.cleanupOwner) {
            throw new Error(`Unknown agent temporary asset: ${asset.assetId}`);
        }
    }
    const next = {
        ...run,
        updatedAt: transferredAt,
        temporaryAssets: run.temporaryAssets.filter(
            (asset) => !assetKeys.has(`${asset.assetId}\u0000${asset.cleanupOwner}`)
        ),
        preparedStemImports: run.preparedStemImports.filter((recovery) => !recoveryBatchIds.has(recovery.batchId)),
    } satisfies AgentRun;
    const runs = [...state.runs];
    runs[index] = requireAdmittedAgentRun(next);
    const preparedStemImportRecoveryLedger = getPreparedStemImportRecoveryLedger(state).filter(
        (recovery) => recovery.runId !== input.runId || !recoveryBatchIds.has(recovery.batchId)
    );
    persistAgentRunState(
        withPreparedStemImportRecoveryLedger({ ...state, runs }, preparedStemImportRecoveryLedger),
        transferredAt
    );
    return structuredClone(next);
}

export const preparedStemImportFunctions = {
    registerAgentRunTemporaryAsset,
    recordAgentRunPreparedStemImportRecovery,
    forgetAgentRunPreparedStemImportRecovery,
    getAgentRunPreparedStemImportRecovery,
    requireAgentRunPreparedStemManualRepair,
    releaseAgentRunTemporaryAsset,
    prepareAgentRunTemporaryAssetCleanup,
    forgetAgentRunTemporaryAsset,
    transferAgentRunPreparedStemImportResources,
} as const;
